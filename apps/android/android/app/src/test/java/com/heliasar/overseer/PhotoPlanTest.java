package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.OwnerFaceIdentityDetector.NormalizedBox;
import com.heliasar.overseer.PhotoPlan.Phase;
import java.util.List;
import java.util.stream.IntStream;
import org.junit.Test;

public class PhotoPlanTest {
    private static NormalizedBox face(double x, double size) { return new NormalizedBox(x, 0.2, x + 0.7 * size, 0.2 + size); }

    private static List<NormalizedBox> people(int count) {
        return IntStream.range(0, count).mapToObj(index -> face(0.1 + 0.25 * index, 0.1)).toList();
    }

    @Test public void countsDownAtOnceWithoutPeopleToWaitFor() {
        var plan = new PhotoPlan(null, 5_000, 3, 60_000, 1_000);
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 3), plan.at(1_000));
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 3), plan.at(1_999));
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 2), plan.at(2_000));
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 1), plan.at(3_999));
        assertEquals(new PhotoPlan.Step(Phase.SHOOT, 0), plan.at(4_000));
    }

    @Test public void everyNextMomentChangesWhatItSays() {
        var plan = new PhotoPlan(null, 0, 3, 0, 0);
        long now = 0;
        for (int left = 3; left > 0; left--) {
            assertEquals(new PhotoPlan.Step(Phase.COUNTING, left), plan.at(now));
            now = plan.nextAt(now);
        }
        assertEquals(3_000, now);
        assertEquals(Phase.SHOOT, plan.at(now).phase());
    }

    @Test public void waitsUntilEveryoneIsInThePictureAndStaysThere() {
        var plan = new PhotoPlan(2, 1_000, 2, 30_000, 0);
        for (long now = 0; now <= 3_000; now += 100) {
            plan.seen(people(1), now);
            assertEquals(Phase.WAITING, plan.at(now).phase());
        }
        for (long now = 3_100; now < 4_100; now += 100) {
            plan.seen(people(2), now);
            assertEquals(Phase.WAITING, plan.at(now).phase());
        }
        plan.seen(people(3), 4_100);
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 2), plan.at(4_100));
        assertEquals(Phase.SHOOT, plan.at(6_100).phase());
    }

    @Test public void aBlinkOfTheDetectorDoesNotStartAnewButALeavingPersonDoes() {
        var plan = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        plan.seen(people(1), 0);
        plan.seen(people(0), 400);
        plan.seen(people(1), 600);
        plan.seen(people(1), 1_000);
        assertEquals(Phase.COUNTING, plan.at(1_000).phase());

        var left = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        left.seen(people(1), 0);
        left.seen(people(0), 800);
        left.seen(people(1), 900);
        left.seen(people(1), 1_500);
        assertEquals(Phase.WAITING, left.at(1_500).phase());
        left.seen(people(1), 1_900);
        assertEquals(Phase.COUNTING, left.at(1_900).phase());
    }

    @Test public void aCameraWithoutFramesProvesNothing() {
        var plan = new PhotoPlan(1, 1_000, 1, 5_000, 0);
        plan.seen(people(1), 0);
        assertEquals(Phase.WAITING, plan.at(1_200).phase());
        assertEquals(Phase.GAVE_UP, plan.at(5_000).phase());
    }

    @Test public void doesNotGiveUpOnPeopleWhoJustGotReady() {
        var plan = new PhotoPlan(1, 2_000, 1, 5_000, 0);
        plan.seen(people(1), 4_500);
        plan.seen(people(1), 5_000);
        assertEquals(Phase.WAITING, plan.at(5_000).phase());
        plan.seen(people(1), 5_600);
        plan.seen(people(1), 6_500);
        assertEquals(Phase.COUNTING, plan.at(6_500).phase());
    }

    @Test public void waitsWhileTheyMoveAndCountsDownOnceTheyStand() {
        var plan = new PhotoPlan(2, 3_000, 3, 60_000, 0);
        // Both are whole in the picture all the time, and walk through it for 6 s.
        for (long now = 0; now <= 6_000; now += 150) {
            double x = 0.1 + 0.1 * now / 1_000;
            plan.seen(List.of(face(x, 0.1), face(x + 0.15, 0.1)), now);
            assertEquals("at " + now, Phase.WAITING, plan.at(now).phase());
        }
        var there = List.of(face(0.7, 0.1), face(0.85, 0.1));
        for (long now = 6_150; now < 8_700; now += 150) {
            plan.seen(there, now);
            assertEquals("at " + now, Phase.WAITING, plan.at(now).phase());
        }
        plan.seen(there, 9_200);
        assertEquals(Phase.COUNTING, plan.at(9_200).phase());
    }

    @Test public void comingCloserIsMovingToo() {
        var plan = new PhotoPlan(1, 3_000, 3, 60_000, 0);
        for (long now = 0; now <= 6_000; now += 150) {
            plan.seen(List.of(face(0.4, 0.1 + 0.02 * now / 1_000)), now);
            assertEquals("at " + now, Phase.WAITING, plan.at(now).phase());
        }
    }

    @Test public void swayingABitIsStandingStill() {
        var plan = new PhotoPlan(1, 3_000, 3, 60_000, 0);
        for (long now = 0; now <= 3_000; now += 150)
            plan.seen(List.of(face(0.4 + 0.03 * Math.sin(now / 300.0), 0.1)), now);
        assertEquals(Phase.COUNTING, plan.at(3_000).phase());
    }

    @Test public void someoneWhoIsLostForAMomentAndMovedMeanwhileIsNotStill() {
        var plan = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        plan.seen(List.of(face(0.2, 0.1)), 0);
        plan.seen(List.of(), 400);
        plan.seen(List.of(face(0.5, 0.1)), 800);
        plan.seen(List.of(face(0.5, 0.1)), 1_200);
        assertEquals(Phase.WAITING, plan.at(1_200).phase());
        plan.seen(List.of(face(0.5, 0.1)), 1_800);
        assertEquals(Phase.COUNTING, plan.at(1_800).phase());
    }

    @Test public void someoneElseWhoPassesDoesNotHoldItUp() {
        var plan = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        for (long now = 0; now <= 1_000; now += 100)
            plan.seen(now % 200 == 0 ? people(1) : List.of(face(0.1, 0.1), face(0.3 + now / 2_000.0, 0.1)), now);
        assertEquals(Phase.COUNTING, plan.at(1_000).phase());
    }

    @Test public void nobodyWaitsForeverForSomeoneWhoFidgets() {
        var plan = new PhotoPlan(2, 3_000, 3, 60_000, 0);
        long started = -1;
        for (long now = 0; now <= 30_000 && started < 0; now += 150) {
            plan.seen(List.of(face(0.1, 0.1), face(now % 1_200 < 600 ? 0.4 : 0.55, 0.1)), now);
            if (plan.at(now).phase() == Phase.COUNTING) started = now;
        }
        assertEquals(13_000, started, 150);
    }

    @Test public void withoutACountdownItShootsAtOnce() {
        assertEquals(Phase.SHOOT, new PhotoPlan(null, 0, 0, 0, 7).at(7).phase());
        assertTrue(new PhotoPlan(1, 0, 0, 1_000, 0).nextAt(0) > 0);
    }
}
