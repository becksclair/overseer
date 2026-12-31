package com.heliasar.overseer.wear;

/** Paths shared by the phone listener and its paired watch. */
public final class WearProtocol {
    public static final String PHONE_CAPABILITY = "overseer_phone_v1";
    private static final String BASE = "/overseer/wear/v1/";
    public static final String OLD_THREADS = BASE + "threads";
    public static final String OLD_MESSAGES = BASE + "messages";
    public static final String OFFER = BASE + "offer";
    public static final String END = BASE + "end";
    public static final String STATUS = BASE + "status";
    public static final String ENDED = BASE + "ended";
    public static final String ANALYSIS_MODE = BASE + "analysis_mode";
    public static final String PERSONA = BASE + "persona";
    public static final String CONVERSATION = BASE + "conversation";

    private WearProtocol() {}
}
