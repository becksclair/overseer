"""Read the ledger of a lab's daemon. The daemon writes it, so it could put a link in its place."""

import sqlite3


def open_ledger(path):
    """A read-only connection to that file and no other. SQLite follows a link unless told not to,
    and Python's module cannot tell it, so this asks which file it opened. It already follows none
    for the files it keeps beside a database."""
    expected = path.parent.resolve() / path.name
    db = sqlite3.connect(expected.as_uri() + "?mode=ro", uri=True)
    if db.execute("PRAGMA database_list").fetchone()[2] != str(expected):
        db.close()
        raise RuntimeError(f"{path} is a link, so it is not followed")
    return db
