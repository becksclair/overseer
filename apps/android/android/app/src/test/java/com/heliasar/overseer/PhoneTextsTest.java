package com.heliasar.overseer;

import static org.junit.Assert.*;

import java.util.List;
import org.junit.Test;

public class PhoneTextsTest {
    private static final String INES = "+34600111222";

    private static boolean matches(String wanted, String address, String... numbers) {
        return PhoneTexts.matches(wanted, List.of(numbers), address);
    }

    @Test public void aNumberMatchesHoweverItIsDialled() {
        for (String wanted : new String[]{"+34 600 111 222", "600111222", "0034600111222", "(600) 111-222"})
            assertTrue(wanted, matches(wanted, INES));
        assertTrue(matches("07700 900123", "+447700900123"));
        assertTrue(matches("22556", "22556"));
        assertFalse("the end of a longer number", matches("22556", "+34600122556"));
        assertFalse(matches("600111222", "+34600111223"));
        assertFalse(matches("600111222", ""));
        assertFalse(matches("+", INES));
        assertTrue(matches("016", "016"));
        assertFalse("another service", matches("016", "16"));
    }

    @Test public void aNameMatchesTheSenderOrTheNumbersSavedForIt() {
        assertTrue(matches("parcelbox", "ParcelBox"));
        assertTrue(matches("Inés", INES, "600 111 222"));
        assertTrue("both people with that name", matches("Inés", "+34600111333", "600 111 222", "600 111 333"));
        assertFalse(matches("Inés", INES));
        assertFalse(matches("Inés", INES, "600 111 333"));
        assertFalse("digits in a name", matches("O2", "2"));
        assertFalse(matches("365Bank", "365"));
        assertTrue("saved for that name", matches("365Bank", "365", "365"));
    }

    @Test public void theComputerLearnsWhoseChoiceItIs() {
        assertEquals("off", PhoneTexts.state(false, true));
        assertEquals("off", PhoneTexts.state(false, false));
        assertEquals("notAllowed", PhoneTexts.state(true, false));
        assertEquals("on", PhoneTexts.state(true, true));
    }
}
