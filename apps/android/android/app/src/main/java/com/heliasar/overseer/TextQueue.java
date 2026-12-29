package com.heliasar.overseer;

import java.util.HashSet;
import java.util.Set;

/**
 * Which texts of Android's message store the computer still lacks. Android leaves some with a code
 * out of the store for up to three hours, so one can show up behind newer ones. What was sent is
 * therefore known by its ID, and each look goes back further than Android holds a text.
 */
final class TextQueue {
    static final long HELD_BACK_MS = 3 * 60 * 60_000L;
    /** The rest is room for a clock that is set back and for a store that was busy. */
    static final long LOOK_BACK_MS = HELD_BACK_MS + 60 * 60_000L;

    /** Every text received from then on is sent. */
    final long since;
    /** The highest ID that was seen. A text can carry an earlier time than others from before it. */
    long id;
    /** When everything that the store showed had been sent. */
    long checked;
    /** The ID and time of each one sent, because the IDs start again if Android rebuilds its store. */
    final Set<String> sent;

    TextQueue(long since, long id, long checked, Set<String> sent) {
        this.since = since;
        this.id = id;
        this.checked = checked;
        this.sent = new HashSet<>(sent);
    }

    /** From the last complete look and not from now, or a phone that was off for a day would miss some. */
    long from(long now) { return Math.max(since, Math.min(checked, now) - LOOK_BACK_MS); }

    /** A new ID alone says little, because older texts get one too when somebody restores a backup. */
    long earliest() { return since - LOOK_BACK_MS; }

    private static String key(long id, long date) { return id + ":" + date; }

    boolean lacks(long id, long date, long now) {
        return (date >= from(now) || id > this.id && date >= earliest()) && !sent.contains(key(id, date));
    }

    void confirm(long id, long date) {
        this.id = Math.max(this.id, id);
        sent.add(key(id, date));
    }

    /** What is older than the next look goes back need not be known any more. */
    void complete(long at) {
        checked = at;
        long from = from(at);
        sent.removeIf(key -> Long.parseLong(key.substring(key.indexOf(':') + 1)) < from);
    }
}
