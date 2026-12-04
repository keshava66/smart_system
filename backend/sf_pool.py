"""Small pool of open Snowflake connections, and how a Snowflake failure is reported.

Logging in to Snowflake (key-pair auth) costs a round trip or two on every new
connection. The IT Checks page makes two calls each time it opens, so keeping a
few logged-in connections around saves that wait.

Rules:
  * A connection idle longer than max_idle, or older than max_age, is closed
    instead of reused, so we never hand out an expired session.
  * If the code using a connection raises a Snowflake error, that connection is
    thrown away, not returned, in case the session is broken.
  * At most max_idle_conns sit idle; extra ones are closed on release.
  * A background sweep closes idle connections as soon as they pass those
    limits. Left until the next request (which may be hours away), their
    session would have expired on Snowflake's side by then, and closing it
    makes the driver log "Master token expired" and a failed logout.
"""
import logging
import threading
import time
import uuid
from contextlib import contextmanager

logger = logging.getLogger(__name__)

SNOWFLAKE_UNAVAILABLE = "Snowflake isn't answering right now. Try again in a few minutes."


def snowflake_unavailable(exc) -> bool:
    """True when Snowflake itself (or the network to it) refused or dropped the
    request: an outage or maintenance to wait out, not a bug in the query."""
    text = str(exc)
    return (
        "503 Service Unavailable" in text or "502 Bad Gateway" in text or "504 Gateway" in text
        or "HTTP request failed after retries" in text   # 000004: the driver gave up retrying
        or getattr(exc, "errno", None) in (4, 250001, 250003)  # 250001/250003: couldn't connect / request failed
    )


def internal_error_message(what: str, exc: Exception, log: logging.Logger = logger) -> str:
    """What the browser may see when `what` failed, never driver text (SQL, hosts,
    object names). A Snowflake outage is one warning line and says to wait; anything
    else is logged in full with its stack under a short reference the person can quote."""
    if getattr(exc, "status_code", None) and isinstance(getattr(exc, "detail", None), str):
        return exc.detail  # an HTTPException already says what the person should see
    if snowflake_unavailable(exc):
        first = (str(exc).strip().splitlines() or [""])[0][:300]
        log.warning(f"{what}: Snowflake unavailable: {first}")
        return f"{what}. {SNOWFLAKE_UNAVAILABLE}"
    ref = uuid.uuid4().hex[:8]
    log.error(f"{what} [ref {ref}]: {type(exc).__name__}: {exc}", exc_info=exc)
    return f"{what}. Try again; if it keeps failing, quote reference {ref}."


class SnowflakePool:
    def __init__(self, connect, max_idle_conns=4, max_idle=600, max_age=3000, clock=time.monotonic, sweep_every=60.0):
        self._connect = connect
        self._max_idle_conns = max_idle_conns
        self._max_idle = max_idle
        self._max_age = max_age
        self._clock = clock
        self._lock = threading.Lock()
        self._idle = []   # [(conn, created_at, released_at)], newest last
        self._closed = False
        self._doomed = set()  # ids of connections that must not go back in the pool
        self._sweep_every = sweep_every
        self._sweeper = None
        self._stop = threading.Event()

    def _usable(self, conn, created, released, now):
        if now - released > self._max_idle or now - created > self._max_age:
            return False
        try:
            return not conn.is_closed()
        except Exception:
            return False

    @staticmethod
    def _close(conn):
        try:
            conn.close()
        except Exception as e:  # already gone, nothing to do
            logger.debug("Snowflake close failed: %s", e)

    def _acquire(self):
        now = self._clock()
        stale = []
        picked = None
        with self._lock:
            while self._idle:
                conn, created, released = self._idle.pop()
                if self._usable(conn, created, released, now):
                    picked = (conn, created)
                    break
                stale.append(conn)
        for c in stale:
            self._close(c)
        if picked:
            return picked
        return self._connect(), self._clock()

    def sweep(self):
        """Close idle connections that are past max_idle or max_age now."""
        now = self._clock()
        with self._lock:
            keep, stale = [], []
            for item in self._idle:
                (keep if self._usable(*item, now) else stale).append(item)
            self._idle = keep
        for conn, _, _ in stale:
            self._close(conn)

    def _start_sweeper(self):
        # called with the lock held, when the first connection goes idle
        if self._sweeper or not self._sweep_every:
            return

        def run():
            while not self._stop.wait(self._sweep_every):
                try:
                    self.sweep()
                except Exception:  # never let the sweep thread die
                    logger.exception("Snowflake pool sweep failed")

        self._sweeper = threading.Thread(target=run, name="sf-pool-sweep", daemon=True)
        self._sweeper.start()

    def discard(self, conn):
        """Close this connection when it's released instead of reusing it
        (e.g. a query on it timed out and may still be running)."""
        with self._lock:
            self._doomed.add(id(conn))

    def _release(self, conn, created, broken):
        with self._lock:
            if id(conn) in self._doomed:
                self._doomed.discard(id(conn))
                broken = True
        if broken:
            self._close(conn)
            return
        with self._lock:
            if not self._closed and len(self._idle) < self._max_idle_conns:
                self._idle.append((conn, created, self._clock()))
                self._start_sweeper()
                return
        self._close(conn)

    @contextmanager
    def connection(self):
        conn, created = self._acquire()
        broken = False
        try:
            yield conn
        except BaseException as e:
            # HTTPException etc. are normal results; only driver errors mean the session may be bad.
            broken = _is_driver_error(e)
            raise
        finally:
            self._release(conn, created, broken)

    def close_all(self):
        self._stop.set()
        with self._lock:
            self._closed = True
            idle, self._idle = self._idle, []
        for conn, _, _ in idle:
            self._close(conn)


def _is_driver_error(e):
    try:
        from snowflake.connector.errors import Error as SnowflakeError
    except ImportError:  # pragma: no cover
        return True
    return isinstance(e, (SnowflakeError, OSError)) or not isinstance(e, Exception)
