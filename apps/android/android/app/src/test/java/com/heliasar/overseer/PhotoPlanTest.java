package com.heliasar.overseer;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import com.heliasar.overseer.PhotoPlan.Phase;
import org.junit.Test;

public class PhotoPlanTest {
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
            plan.seen(1, now);
            assertEquals(Phase.WAITING, plan.at(now).phase());
        }
        for (long now = 3_100; now < 4_100; now += 100) {
            plan.seen(2, now);
            assertEquals(Phase.WAITING, plan.at(now).phase());
        }
        plan.seen(3, 4_100);
        assertEquals(new PhotoPlan.Step(Phase.COUNTING, 2), plan.at(4_100));
        assertEquals(Phase.SHOOT, plan.at(6_100).phase());
    }

    @Test public void aBlinkOfTheDetectorDoesNotStartAnewButALeavingPersonDoes() {
        var plan = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        plan.seen(1, 0);
        plan.seen(0, 400);
        plan.seen(1, 600);
        plan.seen(1, 1_000);
        assertEquals(Phase.COUNTING, plan.at(1_000).phase());

        var left = new PhotoPlan(1, 1_000, 1, 30_000, 0);
        left.seen(1, 0);
        left.seen(0, 800);
        left.seen(1, 900);
        left.seen(1, 1_500);
        assertEquals(Phase.WAITING, left.at(1_500).phase());
        left.seen(1, 1_900);
        assertEquals(Phase.COUNTING, left.at(1_900).phase());
    }

    @Test public void aCameraWithoutFramesProvesNothing() {
        var plan = new PhotoPlan(1, 1_000, 1, 5_000, 0);
        plan.seen(1, 0);
        assertEquals(Phase.WAITING, plan.at(1_200).phase());
        assertEquals(Phase.GAVE_UP, plan.at(5_000).phase());
    }

    @Test public void doesNotGiveUpOnPeopleWhoJustGotReady() {
        var plan = new PhotoPlan(1, 2_000, 1, 5_000, 0);
        plan.seen(1, 4_500);
        plan.seen(1, 5_000);
        assertEquals(Phase.WAITING, plan.at(5_000).phase());
        plan.seen(1, 5_600);
        plan.seen(1, 6_500);
        assertEquals(Phase.COUNTING, plan.at(6_500).phase());
    }

    @Test public void withoutACountdownItShootsAtOnce() {
        assertEquals(Phase.SHOOT, new PhotoPlan(null, 0, 0, 0, 7).at(7).phase());
        assertTrue(new PhotoPlan(1, 0, 0, 1_000, 0).nextAt(0) > 0);
    }
}
