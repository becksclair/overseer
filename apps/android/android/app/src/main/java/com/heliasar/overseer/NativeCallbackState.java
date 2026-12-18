package com.heliasar.overseer;

/** Pure state seam for fencing asynchronous native callbacks without Android runtime dependencies. */
final class NativeCallbackState<T> {
    record ActiveCall(String sessionId, int connectionEpoch, String voiceCallId) {}

    /** A new object per logical call, stable across control epochs and media replacement. */
    static final class Owner {
        private ActiveCall fence;
        private boolean replacementAllowed;

        Owner(String sessionId, int epoch, String serviceId) {
            fence = new ActiveCall(sessionId, epoch, serviceId);
        }
    }

    private Owner owner;
    private long controlGeneration;
    private long pendingGeneration;
    private T pendingControl;

    synchronized Owner claimActiveCall(String sessionId, int epoch, String serviceId) {
        if (owner != null) return null;
        return owner = new Owner(sessionId, epoch, serviceId);
    }

    synchronized Owner ownedCall(String sessionId, int epoch, String serviceId) {
        if (owner == null || !owner.fence.sessionId().equals(sessionId)) return null;
        // Legacy callers have no foreground-service identity and must supply the exact epoch.
        if (serviceId == null) return owner.fence.voiceCallId() == null && owner.fence.connectionEpoch() == epoch ? owner : null;
        return serviceId.equals(owner.fence.voiceCallId()) ? owner : null;
    }

    synchronized ActiveCall current(Owner candidate) {
        return candidate != null && owner == candidate ? owner.fence : null;
    }

    synchronized void advanceActiveCallEpoch(String sessionId, int epoch) {
        if (owner != null && owner.fence.sessionId().equals(sessionId) && epoch > owner.fence.connectionEpoch())
            owner.fence = new ActiveCall(sessionId, epoch, owner.fence.voiceCallId());
    }

    synchronized void authorizeReplacement(Owner candidate) {
        if (current(candidate) != null) owner.replacementAllowed = true;
    }

    synchronized Owner claimReplacement(String sessionId, int epoch, String serviceId) {
        Owner candidate = ownedCall(sessionId, epoch, serviceId);
        if (candidate == null || serviceId == null || candidate.fence.connectionEpoch() != epoch ||
            !candidate.replacementAllowed) return null;
        candidate.replacementAllowed = false;
        return candidate;
    }

    synchronized Owner claimAnalysisSwap(String sessionId, int epoch, String serviceId) {
        Owner candidate = ownedCall(sessionId, epoch, serviceId);
        if (candidate == null || serviceId == null || candidate.fence.connectionEpoch() != epoch)
            return null;
        return candidate;
    }

    synchronized void releaseActiveCall(Owner candidate) {
        if (owner == candidate) owner = null;
    }

    synchronized ActiveCall detachActiveCall() {
        ActiveCall detached = current(owner);
        owner = null;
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
