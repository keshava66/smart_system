// The "session expired" card. Styles live in index.html (.sx-*) so the very
// same card can be drawn before the app has loaded, when coming back from
// signing in, and then taken over by the app without a visible change.

export default function SessionCard({ body, busy, onSignIn, buttonRef, spinDelay, dotsDelay, dialog = true }) {
  return (
    <div
      className="sx-card"
      role={dialog ? 'alertdialog' : undefined}
      aria-modal={dialog || undefined}
      aria-labelledby={dialog ? 'sx-title' : undefined}
      aria-describedby={dialog ? 'sx-body' : undefined}
    >
      <div className="sx-bar" />
      <div className="sx-in">
        <div className="sx-kick"><i />Session ended</div>
        <h2 id="sx-title" className="sx-title">Your session has expired</h2>
        <p id="sx-body" className="sx-body">{body}</p>
        <button
          ref={buttonRef}
          type="button"
          className="sx-btn"
          onClick={onSignIn}
          disabled={busy}
          aria-busy={busy}
        >
          {busy ? (
            <>
              <span className="sx-spin" style={spinDelay ? { animationDelay: spinDelay } : undefined} aria-hidden="true" />
              <span>Signing in<span className="sx-dots" style={dotsDelay ? { animationDelay: dotsDelay } : undefined} aria-hidden="true">...</span></span>
            </>
          ) : 'Sign back in'}
        </button>
        <p className="sx-note">You will come back to this page after signing in.</p>
      </div>
    </div>
  );
}
