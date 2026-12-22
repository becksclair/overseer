package com.heliasar.overseer;

import com.getcapacitor.JSObject;
import java.util.function.BooleanSupplier;
import java.util.function.Consumer;
import java.util.function.Function;

/** The assistant attachment's location requests. Runs on the main looper. */
final class AssistantCallLocation {
    final AssistantVoice.Binding binding;
    private boolean released;
    private Pending pending;

    private static final class Pending {
        final String id;
        Runnable cancel;
        Consumer<JSObject> reply;

        Pending(String id) { this.id = id; }
    }

    AssistantCallLocation(AssistantVoice.Binding binding) { this.binding = binding; }

    boolean handles(AssistantVoice.Binding target, PhoneAction action) {
        return "location".equals(action.kind()) && binding.equals(target);
    }

    void request(String id, BooleanSupplier allowed, Function<Consumer<JSObject>, Runnable> sample,
                 Consumer<JSObject> reply) {
        if (pending != null && pending.id.equals(id)) return;
        if (released || !allowed.getAsBoolean()) {
            reply.accept(unavailable());
            return;
        }
        if (pending != null) {
            reply.accept(PhoneActions.unavailable("Another phone location request is in progress."));
            return;
        }
        Pending request = new Pending(id);
        pending = request;
        request.reply = reply;
        request.cancel = sample.apply(result -> {
            if (pending != request) return;
            pending = null;
            reply.accept(allowed.getAsBoolean() ? result : unavailable());
        });
    }

    void unavailableNow() {
        Pending request = pending;
        screenOff();
        if (request != null) request.reply.accept(unavailable());
    }

    void release() {
        released = true;
        screenOff();
    }

    void screenOff() {
        Pending request = pending;
        pending = null;
        if (request != null) request.cancel.run();
    }

    static JSObject unavailable() { return PhoneActions.unavailable("Phone location unavailable."); }
}
