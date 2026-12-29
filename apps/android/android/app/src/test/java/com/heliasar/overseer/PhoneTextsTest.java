package com.heliasar.overseer;

import static org.junit.Assert.*;
import org.junit.Test;

public class PhoneTextsTest {
    @Test public void aNumberMatchesHoweverItIsDialled() {
        for (String wanted : new String[]{"+34 600 111 222", "600111222", "0034600111222", "(600) 111-222"})
            assertTrue(wanted, PhoneTexts.matches(wanted, "+34600111222", null));
        assertTrue(PhoneTexts.matches("07700 900123", "+447700900123", null));
        assertTrue(PhoneTexts.matches("22556", "22556", null));
        assertFalse("the end of a longer number", PhoneTexts.matches("22556", "+34600122556", null));
        assertFalse(PhoneTexts.matches("600111222", "+34600111223", null));
        assertFalse(PhoneTexts.matches("600111222", "", null));
        assertFalse(PhoneTexts.matches("+", "+34600111222", null));
    }

    @Test public void aNameMatchesTheSenderOrTheContact() {
        assertTrue(PhoneTexts.matches("parcelbox", "ParcelBox", null));
        assertTrue(PhoneTexts.matches("Inés", "+34600111222", "Ines Prado"));
        assertTrue("both people with that name", PhoneTexts.matches("prado ines", "+34600111333", "Inés Prado / Ines"));
        assertFalse(PhoneTexts.matches("Inés", "+34600111222", null));
        assertFalse(PhoneTexts.matches("Inés Soto", "+34600111222", "Ines Prado"));
    }

    @Test public void theComputerLearnsWhoseChoiceItIs() {
        assertEquals("off", PhoneTexts.state(false, true));
        assertEquals("off", PhoneTexts.state(false, false));
        assertEquals("notAllowed", PhoneTexts.state(true, false));
        assertEquals("on", PhoneTexts.state(true, true));
    }
}
