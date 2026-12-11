"""Contains-searches that treat % and _ as plain text.

Someone searching for "10%" or "FILE_01" means those characters literally,
not as LIKE wildcards. Postgres already uses backslash as its LIKE escape,
Snowflake has none, so Snowflake queries add SNOWFLAKE_ESCAPE after the
pattern.
"""

# '\\' inside a Snowflake string literal is one backslash
SNOWFLAKE_ESCAPE = " ESCAPE '\\\\'"


def like_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def contains(text: str) -> str:
    return f"%{like_escape(text)}%"
