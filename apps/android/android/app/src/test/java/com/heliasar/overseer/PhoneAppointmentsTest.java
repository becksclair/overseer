package com.heliasar.overseer;

import static org.junit.Assert.*;

import com.heliasar.overseer.PhoneAppointments.Target;
import java.util.List;
import org.junit.Test;

public class PhoneAppointmentsTest {
    private static final Target HOLIDAYS = new Target(1, "Holidays", "ana@example.com", false, false);
    private static final Target READ_ONLY = new Target(2, "Ana", "ana@example.com", true, false);
    private static final Target MAIN = new Target(3, "Ana", "ana@example.org", true, true);
    private static final Target FAMILY = new Target(4, "Family", "ana@example.org", false, true);
    private static final Target OTHER_FAMILY = new Target(5, "Family", "club@example.org", false, true);

    @Test public void theMainCalendarIsUsedUnlessOneIsNamed() {
        var all = List.of(HOLIDAYS, FAMILY, READ_ONLY, MAIN);
        assertEquals(MAIN, PhoneAppointments.choose(all, null));
        assertEquals(FAMILY, PhoneAppointments.choose(all, "family"));
        assertNull(PhoneAppointments.choose(all, "Holidays"));
        assertNull(PhoneAppointments.choose(all, "Work"));
    }

    @Test public void whatCanBeUsedInsteadIsNamedSoThatItIsFoundAgain() {
        var all = List.of(HOLIDAYS, READ_ONLY, FAMILY, OTHER_FAMILY);
        assertNull(PhoneAppointments.choose(all, null));
        assertNull(PhoneAppointments.choose(all, "Family"));
        var names = PhoneAppointments.names(all);
        assertEquals(List.of("Family (ana@example.org)", "Family (club@example.org)"), names);
        assertEquals(OTHER_FAMILY, PhoneAppointments.choose(all, names.get(1)));
        assertEquals(List.of(), PhoneAppointments.names(List.of(HOLIDAYS, READ_ONLY)));
    }

    @Test public void onlyItsOwnEventsHaveAnId() {
        assertEquals("ab12", PhoneAppointments.entry("overseer:appointment/ab12"));
        assertNull(PhoneAppointments.entry("https://example.com/ab12"));
        assertNull(PhoneAppointments.entry(null));
    }
}
