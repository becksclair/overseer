package com.heliasar.overseer;

import static org.junit.Assert.*;
import java.util.ArrayList;
import java.util.List;
import java.util.Set;
import org.junit.Test;

public class TextQueueTest {
    private static final long MINUTE = 60_000;
    private static final long HOUR = 60 * MINUTE;
    private static final long START = 1_000 * HOUR;

    /** A text with the time from which Android shows it. */
    private record Text(long id, long date, long shown) {}

    private final List<Text> store = new ArrayList<>();
    private TextQueue queue = new TextQueue(START, 10, START, Set.of());

    /** What one run sends. The app is closed between two, so only what it saved is left. */
    private List<Long> run(long now) {
        List<Long> sent = new ArrayList<>();
        for (Text text : store) if (text.shown <= now && queue.lacks(text.id, text.date, now)) {
            sent.add(text.id);
            queue.confirm(text.id, text.date);
        }
        queue.complete(now);
        queue = new TextQueue(queue.since, queue.id, queue.checked, queue.sent);
        return sent;
    }

    private void arrives(long id, long date, long shown) { store.add(new Text(id, date, shown)); }

    @Test public void aTextThatShowsUpAfterANewerOneIsSentOnce() {
        arrives(11, START + MINUTE, START + MINUTE + 5_000);
        arrives(12, START + MINUTE + 1_000, START + MINUTE + 1_000);
        assertEquals(List.of(12L), run(START + MINUTE + 2_000));
        assertEquals(List.of(11L), run(START + MINUTE + 6_000));
        assertEquals(List.of(), run(START + MINUTE + 7_000));
    }

    @Test public void aTextHeldBackForHoursIsSentOnceAndroidShowsIt() {
        long shown = START + MINUTE + TextQueue.HELD_BACK_MS + MINUTE;
        arrives(11, START + MINUTE, shown);
        arrives(12, START + 2 * MINUTE, START + 2 * MINUTE);
        assertEquals(List.of(12L), run(START + 3 * MINUTE));
        arrives(13, START + 3 * HOUR, START + 3 * HOUR);
        assertEquals(List.of(13L), run(START + 3 * HOUR));
        assertEquals(List.of(11L), run(shown));
        assertEquals(List.of(), run(shown + HOUR));
    }

    @Test public void aTextHeldBackBeforeAPhoneWasAwayForDaysIsNotLost() {
        arrives(11, START + MINUTE, START + 4 * HOUR);
        arrives(12, START + 2 * MINUTE, START + 2 * MINUTE);
        assertEquals(List.of(12L), run(START + 3 * MINUTE));
        assertEquals(List.of(11L), run(START + 100 * HOUR));
        assertEquals(List.of(), run(START + 101 * HOUR));
    }

    @Test public void whatCameWhileThePhoneWasOfflineIsSentFromTheStartingPoint() {
        arrives(9, START - 5 * HOUR, START - 5 * HOUR);
        arrives(10, START - MINUTE, START - MINUTE);
        for (int day = 0; day < 5; day++) arrives(11 + day, START + day * 24 * HOUR, START + day * 24 * HOUR);
        assertEquals(List.of(11L, 12L, 13L, 14L, 15L), run(START + 200 * HOUR));
    }

    @Test public void aTimeFromTheNetworkOrAClockSetBackLosesNothing() {
        assertEquals(List.of(), run(START + 50 * HOUR));
        arrives(11, START - HOUR, START);
        assertEquals("an earlier time than its arrival", List.of(11L), run(START + 51 * HOUR));
        arrives(12, START + 2 * HOUR, START + 2 * HOUR);
        assertEquals("the clock was set back", List.of(12L), run(START + 2 * HOUR));
        assertEquals(List.of(), run(START + 3 * HOUR));
    }

    @Test public void aRebuiltStoreDoesNotSendTheTextsFromBeforeItWasTurnedOn() {
        arrives(11, START + MINUTE, START + MINUTE);
        assertEquals(List.of(11L), run(START + 2 * MINUTE));
        // Every text has another ID now, and a new one is numbered below some of the old.
        store.clear();
        for (int n = 0; n < 30; n++) arrives(1 + n, START - (100 + n) * HOUR, START + HOUR);
        arrives(5, START + HOUR, START + HOUR);
        assertEquals(List.of(5L), run(START + HOUR));
        assertEquals("the highest one stays", 11, queue.id);
        arrives(6, START + 2 * HOUR, START + 2 * HOUR);
        assertEquals(List.of(6L), run(START + 2 * HOUR));
    }

    @Test public void whatWasSentIsForgottenOnceNoLookGoesBackToIt() {
        for (int n = 0; n < 50; n++) arrives(11 + n, START + n * MINUTE, START + n * MINUTE);
        assertEquals(50, run(START + HOUR).size());
        assertEquals(List.of(), run(START + 2 * HOUR));
        assertEquals(List.of(), run(START + 20 * HOUR));
        assertTrue(queue.sent.isEmpty());
    }
}
