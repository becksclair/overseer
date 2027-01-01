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
    /** Watch to phone: a channel with a recording. Its name, length in ms and size follow in the path. */
    public static final String DICTATION = BASE + "dictation/";
    /** Phone to watch: which app version it has and how an update is going. */
    public static final String WATCH = BASE + "watch";
    /** Phone to watch: turn wireless debugging "on" or "off", for an update that Bluetooth cannot install. */
    public static final String DEBUGGING = BASE + "debugging";
    /** Phone to watch: a channel with the watch APK. Its size and the attempt follow in the path. */
    public static final String UPDATE = BASE + "update/";
    /** Phone to watch: drop the attempt named in the data. A closed channel still delivers what was sent. */
    public static final String STOP_UPDATE = BASE + "stop_update";

    private WearProtocol() {}
}
