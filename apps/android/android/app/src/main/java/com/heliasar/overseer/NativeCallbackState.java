package com.heliasar.overseer;

/** Pure state seam for fencing asynchronous native callbacks without Android runtime dependencies. */
final class NativeCallbackState<T> {
    record ActiveCall(String sessionId, int connectionEpoch) {}

    private ActiveCall activeCall;
    private long controlGeneration;
    private long pendingGeneration;
    private T pendingControl;

    synchronized boolean claimActiveCall(String sessionId, int connectionEpoch) {
        if (activeCall != null) return false;
        activeCall = new ActiveCall(sessionId, connectionEpoch);
        return true;
    }

    synchronized boolean isActiveCall(String sessionId, int connectionEpoch) {
        return activeCall != null
            && activeCall.sessionId().equals(sessionId)
            && activeCall.connectionEpoch() == connectionEpoch;
    }

    synchronized void advanceActiveCallEpoch(String sessionId, int connectionEpoch) {
        if (activeCall != null && activeCall.sessionId().equals(sessionId))
            activeCall = new ActiveCall(sessionId, connectionEpoch);
    }

    synchronized void releaseActiveCall(String sessionId, int connectionEpoch) {
        if (isActiveCall(sessionId, connectionEpoch)) activeCall = null;
    }

    synchronized ActiveCall detachActiveCall() {
        ActiveCall detached = activeCall;
        activeCall = null;
        return detached;
    }

    synchronized long beginControl(T callback) {
        controlGeneration += 1;
        pendingGeneration = controlGeneration;
        pendingControl = callback;
        return controlGeneration;
    }

    synchronized boolean isCurrentControl(long generation) {
        return generation == controlGeneration;
    }

    synchronized boolean finishControl(long generation) {
        if (generation != controlGeneration) return false;
        controlGeneration += 1;
        return true;
    }

    synchronized T takePendingControl(long generation) {
        if (pendingGeneration != generation) return null;
        T callback = pendingControl;
        pendingControl = null;
        pendingGeneration = 0;
        return callback;
    }

    synchronized T cancelControl() {
        controlGeneration += 1;
        T callback = pendingControl;
        pendingControl = null;
        pendingGeneration = 0;
        return callback;
    }
}
