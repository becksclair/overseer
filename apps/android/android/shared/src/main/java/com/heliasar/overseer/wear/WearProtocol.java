package com.heliasar.overseer.wear;

/** Paths shared by the phone listener and its paired watch. */
public final class WearProtocol {
    public static final String PHONE_CAPABILITY = "overseer_phone_v1";
    private static final String BASE = "/overseer/wear/v1/";
    public static final String THREADS = BASE + "threads";
    public static final String MESSAGES = BASE + "messages";
    public static final String OFFER = BASE + "offer";
    public static final String WARM_OFFER = BASE + "warm_offer";
    public static final String WARM_ACTIVATE = BASE + "warm_activate";
    public static final String WARM_ACTIVATED = BASE + "warm_activated";
    public static final String END = BASE + "end";
    public static final String STATUS = BASE + "status";
    public static final String ENDED = BASE + "ended";
    public static final String ANALYSIS_MODE = BASE + "analysis_mode";
    public static final String MESSAGE_APPENDED = BASE + "message_appended";

    private WearProtocol() {}
}
