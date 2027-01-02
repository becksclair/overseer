package com.heliasar.overseer;

import java.util.concurrent.ThreadLocalRandom;
import org.json.JSONException;
import org.json.JSONObject;

/** The replay cursor describes events applied by this renderer. Incoming frames alone never advance it. */
final class ControlResume {
    final String sessionId;
    final String provider;
    String voiceCallId;
    int sequence;
    int epoch;
    boolean established;
    boolean ready;
    /** Only looks after something in this session, so that it does not become the one to go on with. */
    private final boolean visit;
    private boolean hasSessionFrame;
    private boolean calendarRequested;
    /** The server reads the owner's answers to invitations. An older one refuses a calendar with them. */
    boolean calendarAnswers;
    boolean ownerSpeech;
    private int attempts;

    ControlResume(String sessionId, String provider, String voiceCallId, int afterSequence) {
        this(sessionId, provider, voiceCallId, afterSequence, false);
    }

    ControlResume(String sessionId, String provider, String voiceCallId, int afterSequence, boolean visit) {
        this.visit = visit;
        this.sessionId = sessionId;
        this.provider = provider;
        this.voiceCallId = voiceCallId;
        sequence = afterSequence;
    }

    void beginAttempt() {
        ready = false;
        hasSessionFrame = false;
        calendarRequested = false;
        calendarAnswers = false;
        ownerSpeech = false;
    }

    JSONObject bootstrap(String mode, String phoneName, WearCallBinding wrist) throws JSONException {
        JSONObject message = new JSONObject().put("type", mode).put("sessionId", sessionId)
            .put("provider", provider).put("owner", "android").put("afterSequence", sequence)
            .put("actionApprovalCards", 1).put("pluginApprovalCards", 1)
            .put("messageApprovalCards", 1).put("chatApprovalCards", 1)
            .put("chatRepeatWarnings", 1)
            .put("messageApprovalReasons", 1)
            .put("longApprovalCards", 1).put("approvalCardLanguage", 1).put("approvalFilePreviews", 2).put("draftCards", 1).put("conversationCards", 1)
            .put("phoneActions", 1).put("intentActions", 1).put("photoActions", 1).put("callLocality", 1)
            .put("inboxAlerts", 1);
        if (!visit) message.put("sceneWatch", 1);
        if (!visit) message.put("reminderWatch", 1).put("objectiveWatch", 1);
        message.put("ownerSpeech", 1);
        if (visit) message.put("visit", true);
        else message.put("phoneCallAlerts", 1);
        // The phone can join for text and actions while the same call still uses wrist audio.
        if (voiceCallId == null && wrist != null && wrist.session().equals(sessionId))
            return message.put("voiceCallId", wrist.call());
        message.put(
            "callDevice",
            new JSONObject()
                .put("kind", "phone")
                .put("name", phoneName)
                .put("timeZone", java.util.TimeZone.getDefault().getID())
        );
        if (voiceCallId != null && "openai".equals(provider))
            message.put("callCalendar", 1).put("callCalendarAnswers", 1);
        if (voiceCallId != null) message.put("voiceCallId", voiceCallId);
        return message;
    }

    /** Background calls retain control but cannot read private lists. */
    static JSONObject deferList(boolean foreground, JSONObject hint) throws JSONException {
        if (foreground) return null;
        String deferred = switch (hint.optString("type")) {
            case "reminders.changed" -> "reminders.hidden";
            case "objectives.changed" -> "objectives.hidden";
            default -> null;
        };
        if (deferred == null) return null;
        return new JSONObject().put("type", deferred).put("watch", hint.getString("watch"))
            .put("read", hint.getLong("read"));
    }

    boolean session(JSONObject frame, String recipient) {
        if (!session(frame.optString("sessionId"), frame.optString("owner"),
                frame.optString("provider"), frame.optInt("connectionEpoch"))) return false;
        ownerSpeech = Integer.valueOf(1).equals(frame.opt("ownerSpeech"));
        calendarRequested = recipient != null && recipient.equals(frame.optString("recipientId")) &&
            Integer.valueOf(1).equals(frame.opt("callCalendar")) &&
            "openai".equals(provider) && voiceCallId != null && !voiceCallId.isBlank();
        calendarAnswers = calendarRequested && Integer.valueOf(1).equals(frame.opt("callCalendarAnswers"));
        return true;
    }

    boolean takeCalendarRequest() {
        if (!ready || !calendarRequested || voiceCallId == null) return false;
        calendarRequested = false;
        return true;
    }

    boolean session(String id, String owner, String frameProvider, int nextEpoch) {
        if (!sessionId.equals(id) || !"android".equals(owner) || !provider.equals(frameProvider) || nextEpoch <= epoch)
            return false;
        ready = false;
        hasSessionFrame = true;
        epoch = nextEpoch;
        return true;
    }

    void ready(String id, int frameEpoch, boolean replay) {
        if (replay || !hasSessionFrame || !sessionId.equals(id) || frameEpoch != epoch) return;
        ready = true;
        established = true;
        attempts = 0;
    }

    boolean acceptsCommands() {
        return hasSessionFrame;
    }

    void acknowledge(String id, int frameEpoch, int throughSequence) {
        if (sessionId.equals(id) && epoch > 0 && frameEpoch == epoch)
            sequence = Math.max(sequence, throughSequence);
    }

    boolean canResume(boolean foreground, boolean ownsService) {
        return established && (foreground || (voiceCallId != null && ownsService));
    }

    boolean ownsMedia(String id, int frameEpoch, String serviceId, boolean ownsService) {
        return ready && frameEpoch == epoch && ownsEstablishedMedia(id, serviceId, ownsService);
    }

    boolean ownsEstablishedMedia(String id, String serviceId, boolean ownsService) {
        return established && ownsService && "openai".equals(provider) && sessionId.equals(id) &&
            voiceCallId != null && voiceCallId.equals(serviceId);
    }

    long nextDelayMillis() {
        long ceiling = Math.min(30_000L, 500L << Math.min(attempts, 6));
        attempts = Math.min(attempts + 1, 6);
        return ThreadLocalRandom.current().nextLong(ceiling / 2, ceiling + 1);
    }
}
