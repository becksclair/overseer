package com.heliasar.overseer;

import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.EditText;
import android.widget.GridLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import androidx.activity.OnBackPressedCallback;
import androidx.appcompat.app.AppCompatActivity;
import java.util.List;
import java.util.Locale;
import java.util.Objects;

/**
 * Always-accessible native manual in-call screen and manual dial confirmation pad shown when
 * Overseer holds {@code ROLE_DIALER}.
 *
 * Works over the lock screen ({@code setShowWhenLocked(true)} / {@code setTurnScreenOn(true)}) and
 * operates 100% natively through {@link PhoneLineCallController} with zero dependency on the
 * Capacitor WebView or daemon network connectivity — guaranteeing that a crash or offline daemon
 * never strands a live call or blocks manual dialing, answer, DTMF, audio route switching, or hangup.
 */
public final class PhoneLineInCallActivity extends AppCompatActivity {
    static final String EXTRA_DIAL_NUMBER = "com.heliasar.overseer.extra.DIAL_NUMBER";

    private static final long TICK_MS = 250L;
    private static final long AUTO_CLOSE_DELAY_MS = 1_500L;

    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private PhoneLineCallController controller;
    private PhoneLineCallState.Snapshot latestCall;
    private PhoneLineAutoAnswerScheduler.Snapshot latestAutoAnswer;
    private boolean latestMuted;
    private List<PhoneLineAudioRouteSelector.EndpointInfo> latestEndpoints = List.of();
    private PhoneLineAudioRouteSelector.EndpointInfo latestActiveEndpoint;

    private String lastRenderedCallId;
    private String pendingDialNumber;
    private boolean showDialpad;
    private final StringBuilder dtmfHistory = new StringBuilder();
    private boolean autoCloseScheduled;

    private TextView stateBadge;
    private TextView callerPrimary;
    private TextView callerSecondary;
    private TextView timerText;
    private TextView disconnectText;
    private LinearLayout dialConfirmContainer;
    private EditText dialNumberInput;
    private TextView dialStatusText;
    private LinearLayout autoAnswerBanner;
    private TextView autoAnswerText;
    private LinearLayout routeCard;
    private TextView routeTitle;
    private LinearLayout routeButtonsContainer;
    private LinearLayout inCallControlsRow;
    private CallPersona.Language language;
    private Button muteButton;
    private Button keypadButton;
    private LinearLayout dialpadContainer;
    private TextView dtmfDisplay;
    private LinearLayout ringingActionsRow;
    private Button hangupButton;
    private Button closeButton;

    private final PhoneLineCallController.StateListener stateListener =
        (callState, autoAnswer, muted, endpoints, activeEndpoint) -> mainHandler.post(() -> {
            if (isFinishing() || isDestroyed()) return;
            latestCall = callState;
            latestAutoAnswer = autoAnswer;
            latestMuted = muted;
            latestEndpoints = endpoints;
            latestActiveEndpoint = activeEndpoint;
            renderState();
        });

    private final Runnable tickRunnable = new Runnable() {
        @Override
        public void run() {
            if (isFinishing() || isDestroyed()) return;
            updateTimers();
            mainHandler.postDelayed(this, TICK_MS);
        }
    };

    private final Runnable autoCloseRunnable = () -> {
        if (isFinishing() || isDestroyed()) return;
        if (pendingDialNumber != null) return;
        if (latestCall == null
                || PhoneLineCallState.STATE_IDLE.equals(latestCall.state())
                || PhoneLineCallState.STATE_ENDED.equals(latestCall.state())) {
            finish();
        }
    };

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        language = CallPersona.language(this);
        setShowWhenLocked(true);
        setTurnScreenOn(true);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        controller = PhoneLineCallController.getInstance(getApplicationContext());
        setContentView(buildLayout());
        applyDialIntent(getIntent());

        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                if (isCallLive()) {
                    // Keep the in-call UI alive in background; the CallStyle notification restores it.
                    moveTaskToBack(true);
                } else {
                    finish();
                }
            }
        });
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        PhoneLineCallState.Snapshot current = controller.currentCallState();
        if (!Objects.equals(current.callId(), lastRenderedCallId)) {
            resetTransientCallUi(current.callId());
        }
        applyDialIntent(intent);
        renderState();
    }

    @Override
    protected void onStart() {
        super.onStart();
        controller.addListener(stateListener);
        mainHandler.post(tickRunnable);
    }

    @Override
    protected void onStop() {
        controller.removeListener(stateListener);
        mainHandler.removeCallbacksAndMessages(null);
        autoCloseScheduled = false;
        super.onStop();
    }

    @Override
    protected void onDestroy() {
        mainHandler.removeCallbacksAndMessages(null);
        super.onDestroy();
    }

    private void applyDialIntent(Intent intent) {
        if (intent == null || !intent.hasExtra(EXTRA_DIAL_NUMBER)) return;
        String raw = intent.getStringExtra(EXTRA_DIAL_NUMBER);
        pendingDialNumber = raw != null ? raw.trim() : "";
        if (dialNumberInput != null) {
            dialNumberInput.setText(pendingDialNumber);
            dialNumberInput.setSelection(pendingDialNumber.length());
        }
        if (dialStatusText != null) {
            dialStatusText.setText("");
            dialStatusText.setVisibility(View.GONE);
        }
        mainHandler.removeCallbacks(autoCloseRunnable);
        autoCloseScheduled = false;
    }

    private boolean isCallLive() {
        if (latestCall == null) return false;
        String state = latestCall.state();
        return PhoneLineCallState.STATE_RINGING.equals(state)
            || PhoneLineCallState.STATE_DIALING.equals(state)
            || PhoneLineCallState.STATE_ACTIVE.equals(state);
    }

    private void resetTransientCallUi(String nextCallId) {
        lastRenderedCallId = nextCallId;
        dtmfHistory.setLength(0);
        showDialpad = false;
    }

    private View buildLayout() {
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Color.parseColor("#111318"));

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setGravity(Gravity.CENTER_HORIZONTAL);
        int pad = dp(20);
        root.setPadding(pad, dp(40), pad, dp(32));
        scroll.addView(root);

        stateBadge = new TextView(this);
        stateBadge.setTextColor(Color.WHITE);
        stateBadge.setTextSize(14f);
        stateBadge.setTypeface(Typeface.DEFAULT_BOLD);
        stateBadge.setPadding(dp(16), dp(6), dp(16), dp(6));
        root.addView(stateBadge, wrapParams(0, dp(14)));

        callerPrimary = new TextView(this);
        callerPrimary.setTextColor(Color.WHITE);
        callerPrimary.setTextSize(26f);
        callerPrimary.setTypeface(Typeface.DEFAULT_BOLD);
        callerPrimary.setGravity(Gravity.CENTER);
        root.addView(callerPrimary, matchWidthParams(0, dp(4)));

        callerSecondary = new TextView(this);
        callerSecondary.setTextColor(Color.parseColor("#B0B8C8"));
        callerSecondary.setTextSize(16f);
        callerSecondary.setGravity(Gravity.CENTER);
        root.addView(callerSecondary, matchWidthParams(0, dp(8)));

        timerText = new TextView(this);
        timerText.setTextColor(Color.parseColor("#F472B6"));
        timerText.setTextSize(20f);
        timerText.setTypeface(Typeface.MONOSPACE);
        timerText.setGravity(Gravity.CENTER);
        root.addView(timerText, wrapParams(0, dp(8)));

        disconnectText = new TextView(this);
        disconnectText.setTextColor(Color.parseColor("#F87171"));
        disconnectText.setTextSize(14f);
        disconnectText.setGravity(Gravity.CENTER);
        disconnectText.setVisibility(View.GONE);
        root.addView(disconnectText, matchWidthParams(0, dp(12)));

        // Manual dial confirmation pad (for ACTION_DIAL / tel: intents when holding ROLE_DIALER)
        dialConfirmContainer = new LinearLayout(this);
        dialConfirmContainer.setOrientation(LinearLayout.VERTICAL);
        dialConfirmContainer.setPadding(dp(16), dp(14), dp(16), dp(14));
        dialConfirmContainer.setBackground(pillBackground(Color.parseColor("#1C2029"), dp(14)));
        dialConfirmContainer.setVisibility(View.GONE);

        dialNumberInput = new EditText(this);
        dialNumberInput.setInputType(InputType.TYPE_CLASS_PHONE);
        dialNumberInput.setHint("+34669910242");
        dialNumberInput.setHintTextColor(Color.parseColor("#64748B"));
        dialNumberInput.setTextColor(Color.WHITE);
        dialNumberInput.setTextSize(20f);
        dialNumberInput.setTypeface(Typeface.MONOSPACE);
        dialNumberInput.setGravity(Gravity.CENTER);
        dialNumberInput.setPadding(dp(12), dp(10), dp(12), dp(10));
        dialNumberInput.setBackground(pillBackground(Color.parseColor("#0F1218"), dp(10)));
        dialConfirmContainer.addView(dialNumberInput, matchWidthParams(0, dp(10)));

        dialStatusText = new TextView(this);
        dialStatusText.setTextColor(Color.parseColor("#F87171"));
        dialStatusText.setTextSize(13f);
        dialStatusText.setGravity(Gravity.CENTER);
        dialStatusText.setVisibility(View.GONE);
        dialConfirmContainer.addView(dialStatusText, matchWidthParams(0, dp(10)));

        LinearLayout dialActionRow = new LinearLayout(this);
        dialActionRow.setOrientation(LinearLayout.HORIZONTAL);
        dialActionRow.setGravity(Gravity.CENTER);

        Button cancelDialBtn = styledButton(language.text("Dismiss", "Cerrar", "Chiudi"), Color.parseColor("#334155"));
        cancelDialBtn.setOnClickListener(v -> {
            pendingDialNumber = null;
            finish();
        });
        LinearLayout.LayoutParams dialLp1 = new LinearLayout.LayoutParams(0, dp(52), 1f);
        dialLp1.setMargins(dp(6), 0, dp(6), 0);
        dialActionRow.addView(cancelDialBtn, dialLp1);

        Button placeDialBtn = styledButton(language.text("Call", "Llamar", "Chiama"), Color.parseColor("#16A34A"));
        placeDialBtn.setTextSize(17f);
        placeDialBtn.setOnClickListener(v -> {
            String rawTarget = dialNumberInput.getText() != null
                ? dialNumberInput.getText().toString().trim()
                : "";
            controller.executeControlAsync(() -> {
                PhoneLineCallController.CommandOutcome outcome = controller.placeCall(rawTarget, true);
                mainHandler.post(() -> {
                    if (isFinishing() || isDestroyed()) return;
                    if (outcome.ok()) {
                        pendingDialNumber = null;
                        dialStatusText.setVisibility(View.GONE);
                    } else {
                        dialStatusText.setText(outcome.error() != null ? outcome.error() : language.text(
                            "Could not place call", "No se ha podido llamar", "Non ho potuto chiamare"
                        ));
                        dialStatusText.setVisibility(View.VISIBLE);
                    }
                });
            });
        });
        LinearLayout.LayoutParams dialLp2 = new LinearLayout.LayoutParams(0, dp(52), 1f);
        dialLp2.setMargins(dp(6), 0, dp(6), 0);
        dialActionRow.addView(placeDialBtn, dialLp2);

        dialConfirmContainer.addView(dialActionRow, matchWidthParams(0, 0));
        root.addView(dialConfirmContainer, matchWidthParams(0, dp(16)));

        // Auto-answer countdown banner
        autoAnswerBanner = new LinearLayout(this);
        autoAnswerBanner.setOrientation(LinearLayout.HORIZONTAL);
        autoAnswerBanner.setGravity(Gravity.CENTER_VERTICAL);
        autoAnswerBanner.setPadding(dp(14), dp(10), dp(14), dp(10));
        autoAnswerBanner.setBackground(pillBackground(Color.parseColor("#1E3A5F"), dp(12)));
        autoAnswerBanner.setVisibility(View.GONE);

        autoAnswerText = new TextView(this);
        autoAnswerText.setTextColor(Color.WHITE);
        autoAnswerText.setTextSize(14f);
        autoAnswerText.setTypeface(Typeface.DEFAULT_BOLD);
        LinearLayout.LayoutParams bannerTextLp = new LinearLayout.LayoutParams(
            0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f
        );
        autoAnswerBanner.addView(autoAnswerText, bannerTextLp);

        Button cancelAutoBtn = styledButton(language.text("Cancel", "Cancelar", "Annulla"), Color.parseColor("#334155"));
        cancelAutoBtn.setOnClickListener(v -> {
            String id = latestCall != null ? latestCall.callId() : null;
            controller.cancelAutoAnswer(id, "manual_cancel");
        });
        autoAnswerBanner.addView(cancelAutoBtn, wrapParams(0, 0));
        root.addView(autoAnswerBanner, matchWidthParams(0, dp(16)));

        // Audio route card
        routeCard = new LinearLayout(this);
        routeCard.setOrientation(LinearLayout.VERTICAL);
        routeCard.setPadding(dp(14), dp(12), dp(14), dp(12));
        routeCard.setBackground(pillBackground(Color.parseColor("#1C2029"), dp(14)));

        routeTitle = new TextView(this);
        routeTitle.setTextColor(Color.WHITE);
        routeTitle.setTextSize(14f);
        routeTitle.setTypeface(Typeface.DEFAULT_BOLD);
        routeCard.addView(routeTitle, matchWidthParams(0, dp(8)));

        routeButtonsContainer = new LinearLayout(this);
        routeButtonsContainer.setOrientation(LinearLayout.HORIZONTAL);
        routeCard.addView(routeButtonsContainer, matchWidthParams(0, 0));
        root.addView(routeCard, matchWidthParams(0, dp(18)));

        // Mute + Keypad row
        inCallControlsRow = new LinearLayout(this);
        inCallControlsRow.setOrientation(LinearLayout.HORIZONTAL);
        inCallControlsRow.setGravity(Gravity.CENTER);

        muteButton = styledButton(language.text("Mute", "Silenciar", "Disattiva microfono"), Color.parseColor("#2A303D"));
        muteButton.setOnClickListener(v -> controller.setCallMuted(!latestMuted));
        LinearLayout.LayoutParams ctrlLp = new LinearLayout.LayoutParams(
            0, dp(48), 1f
        );
        ctrlLp.setMargins(dp(6), 0, dp(6), 0);
        inCallControlsRow.addView(muteButton, ctrlLp);

        keypadButton = styledButton(language.text("Keypad", "Teclado", "Tastierino"), Color.parseColor("#2A303D"));
        keypadButton.setOnClickListener(v -> {
            showDialpad = !showDialpad;
            renderDialpadVisibility();
        });
        LinearLayout.LayoutParams ctrlLp2 = new LinearLayout.LayoutParams(
            0, dp(48), 1f
        );
        ctrlLp2.setMargins(dp(6), 0, dp(6), 0);
        inCallControlsRow.addView(keypadButton, ctrlLp2);
        root.addView(inCallControlsRow, matchWidthParams(0, dp(16)));

        // Dialpad
        dialpadContainer = new LinearLayout(this);
        dialpadContainer.setOrientation(LinearLayout.VERTICAL);
        dialpadContainer.setGravity(Gravity.CENTER_HORIZONTAL);
        dialpadContainer.setVisibility(View.GONE);

        dtmfDisplay = new TextView(this);
        dtmfDisplay.setTextColor(Color.parseColor("#E2E8F0"));
        dtmfDisplay.setTextSize(18f);
        dtmfDisplay.setTypeface(Typeface.MONOSPACE);
        dtmfDisplay.setGravity(Gravity.CENTER);
        dialpadContainer.addView(dtmfDisplay, matchWidthParams(0, dp(8)));

        GridLayout grid = new GridLayout(this);
        grid.setColumnCount(3);
        char[] keys = {'1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'};
        for (char digit : keys) {
            Button keyBtn = styledButton(String.valueOf(digit), Color.parseColor("#282F3D"));
            keyBtn.setTextSize(20f);
            keyBtn.setOnClickListener(v -> sendManualDtmf(digit));
            GridLayout.LayoutParams gp = new GridLayout.LayoutParams();
            gp.width = dp(68);
            gp.height = dp(56);
            gp.setMargins(dp(8), dp(6), dp(8), dp(6));
            grid.addView(keyBtn, gp);
        }
        dialpadContainer.addView(grid, wrapParams(0, dp(12)));
        root.addView(dialpadContainer, matchWidthParams(0, dp(12)));

        // Ringing Answer / Reject row
        ringingActionsRow = new LinearLayout(this);
        ringingActionsRow.setOrientation(LinearLayout.HORIZONTAL);
        ringingActionsRow.setGravity(Gravity.CENTER);

        Button rejectBtn = styledButton(language.text("Reject", "Rechazar", "Rifiuta"), Color.parseColor("#DC2626"));
        rejectBtn.setTextSize(17f);
        rejectBtn.setOnClickListener(v -> {
            String id = latestCall != null ? latestCall.callId() : null;
            controller.executeControlAsync(() -> controller.endCall(id, "manual_reject", true));
        });
        LinearLayout.LayoutParams ringBtnLp1 = new LinearLayout.LayoutParams(0, dp(58), 1f);
        ringBtnLp1.setMargins(dp(8), 0, dp(8), 0);
        ringingActionsRow.addView(rejectBtn, ringBtnLp1);

        Button answerBtn = styledButton(language.text("Answer", "Contestar", "Rispondi"), Color.parseColor("#16A34A"));
        answerBtn.setTextSize(17f);
        answerBtn.setOnClickListener(v -> {
            String id = latestCall != null ? latestCall.callId() : null;
            controller.executeControlAsync(() -> controller.answerCall(id, true));
        });
        LinearLayout.LayoutParams ringBtnLp2 = new LinearLayout.LayoutParams(0, dp(58), 1f);
        ringBtnLp2.setMargins(dp(8), 0, dp(8), 0);
        ringingActionsRow.addView(answerBtn, ringBtnLp2);
        root.addView(ringingActionsRow, matchWidthParams(dp(12), dp(12)));

        // Hang Up button
        hangupButton = styledButton(language.text("Hang Up", "Colgar", "Riaggancia"), Color.parseColor("#DC2626"));
        hangupButton.setTextSize(17f);
        LinearLayout.LayoutParams hangLp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT, dp(58)
        );
        hangLp.setMargins(dp(24), dp(12), dp(24), dp(12));
        hangupButton.setOnClickListener(v -> {
            String id = latestCall != null ? latestCall.callId() : null;
            controller.executeControlAsync(() -> controller.endCall(id, "manual_hangup", true));
        });
        root.addView(hangupButton, hangLp);

        // Close button (shown when idle/ended)
        closeButton = styledButton(language.text("Close", "Cerrar", "Chiudi"), Color.parseColor("#334155"));
        closeButton.setVisibility(View.GONE);
        closeButton.setOnClickListener(v -> finish());
        root.addView(closeButton, wrapParams(dp(12), 0));

        return scroll;
    }

    private void renderState() {
        PhoneLineCallState.Snapshot call = latestCall;
        String currentCallId = call != null ? call.callId() : null;
        if (!Objects.equals(currentCallId, lastRenderedCallId)) {
            resetTransientCallUi(currentCallId);
        }

        if (call == null || PhoneLineCallState.STATE_IDLE.equals(call.state())) {
            if (pendingDialNumber != null) {
                stateBadge.setText(language.text("DIAL", "MARCAR", "COMPONI"));
                stateBadge.setBackground(pillBackground(Color.parseColor("#6D28D9"), dp(99)));
                callerPrimary.setText(language.text("Place Outbound Call", "Hacer una llamada", "Fai una chiamata"));
                callerSecondary.setText(language.text(
                    "Confirm or edit E.164 number", "Confirma o edita el número en formato E.164", "Conferma o modifica il numero in formato E.164"
                ));
                callerSecondary.setVisibility(View.VISIBLE);
                timerText.setVisibility(View.GONE);
                disconnectText.setVisibility(View.GONE);
                dialConfirmContainer.setVisibility(View.VISIBLE);
                autoAnswerBanner.setVisibility(View.GONE);
                routeCard.setVisibility(View.GONE);
                inCallControlsRow.setVisibility(View.GONE);
                dialpadContainer.setVisibility(View.GONE);
                ringingActionsRow.setVisibility(View.GONE);
                hangupButton.setVisibility(View.GONE);
                closeButton.setVisibility(View.GONE);
                return;
            }
            stateBadge.setText(language.text("ENDED", "FINALIZADA", "TERMINATA"));
            stateBadge.setBackground(pillBackground(Color.parseColor("#7F1D1D"), dp(99)));
            callerPrimary.setText(language.text("Call Ended", "Llamada finalizada", "Chiamata terminata"));
            callerSecondary.setText("");
            timerText.setVisibility(View.GONE);
            disconnectText.setVisibility(View.GONE);
            dialConfirmContainer.setVisibility(View.GONE);
            autoAnswerBanner.setVisibility(View.GONE);
            routeCard.setVisibility(View.GONE);
            inCallControlsRow.setVisibility(View.GONE);
            dialpadContainer.setVisibility(View.GONE);
            ringingActionsRow.setVisibility(View.GONE);
            hangupButton.setVisibility(View.GONE);
            closeButton.setVisibility(View.VISIBLE);
            scheduleAutoClose();
            return;
        }

        pendingDialNumber = null;
        dialConfirmContainer.setVisibility(View.GONE);
        routeCard.setVisibility(View.VISIBLE);
        mainHandler.removeCallbacks(autoCloseRunnable);
        autoCloseScheduled = false;

        String state = call.state();
        String status = state.toUpperCase(Locale.ROOT);
        stateBadge.setText(switch (state) {
            case PhoneLineCallState.STATE_RINGING -> language.text(status, "ENTRANTE", "IN ARRIVO");
            case PhoneLineCallState.STATE_DIALING -> language.text(status, "LLAMANDO", "IN USCITA");
            case PhoneLineCallState.STATE_ACTIVE -> language.text(status, "EN CURSO", "IN CORSO");
            default -> status;
        });
        int badgeColor = switch (state) {
            case PhoneLineCallState.STATE_RINGING -> Color.parseColor("#14532D");
            case PhoneLineCallState.STATE_ACTIVE -> Color.parseColor("#0E7490");
            case PhoneLineCallState.STATE_DIALING -> Color.parseColor("#6D28D9");
            default -> Color.parseColor("#7F1D1D");
        };
        stateBadge.setBackground(pillBackground(badgeColor, dp(99)));

        String primary = call.callerDisplayName() != null
            ? call.callerDisplayName()
            : call.callerNumber() != null ? call.callerNumber() : language.text(
                "Private / Unknown Caller", "Número oculto o desconocido", "Numero privato o sconosciuto"
            );
        callerPrimary.setText(primary);
        if (call.callerDisplayName() != null && call.callerNumber() != null) {
            callerSecondary.setText(call.callerNumber());
            callerSecondary.setVisibility(View.VISIBLE);
        } else {
            callerSecondary.setVisibility(View.GONE);
        }

        if (call.disconnectCauseLabel() != null) {
            disconnectText.setText(language.text("Disconnect: ", "Desconexión: ", "Disconnessione: ") + call.disconnectCauseLabel());
            disconnectText.setVisibility(View.VISIBLE);
        } else {
            disconnectText.setVisibility(View.GONE);
        }

        boolean isRinging = PhoneLineCallState.STATE_RINGING.equals(state);
        boolean isEnded = PhoneLineCallState.STATE_ENDED.equals(state);

        ringingActionsRow.setVisibility(isRinging ? View.VISIBLE : View.GONE);
        hangupButton.setVisibility(!isRinging && !isEnded ? View.VISIBLE : View.GONE);
        inCallControlsRow.setVisibility(!isRinging && !isEnded ? View.VISIBLE : View.GONE);
        closeButton.setVisibility(isEnded ? View.VISIBLE : View.GONE);
        if (isEnded) scheduleAutoClose();

        muteButton.setText(latestMuted ? language.text("Unmute", "Activar micro", "Attiva microfono") : language.text("Mute", "Silenciar", "Disattiva microfono"));
        muteButton.setBackground(pillBackground(
            latestMuted ? Color.parseColor("#B91C1C") : Color.parseColor("#2A303D"),
            dp(12)
        ));

        renderDialpadVisibility();
        renderAudioRoutes();
        updateTimers();
    }

    private void renderDialpadVisibility() {
        boolean canShow = showDialpad
            && latestCall != null
            && (PhoneLineCallState.STATE_ACTIVE.equals(latestCall.state())
                || PhoneLineCallState.STATE_DIALING.equals(latestCall.state()));
        dialpadContainer.setVisibility(canShow ? View.VISIBLE : View.GONE);
        keypadButton.setText(canShow ? language.text("Hide Keypad", "Ocultar teclado", "Nascondi tastierino") : language.text("Keypad", "Teclado", "Tastierino"));
        dtmfDisplay.setText(dtmfHistory.length() > 0 ? "DTMF: " + dtmfHistory : "");
    }

    private void renderAudioRoutes() {
        String activeName = latestActiveEndpoint != null && !latestActiveEndpoint.name().isBlank()
            ? latestActiveEndpoint.name()
            : latestCall != null && latestCall.audioRoute() != null ? latestCall.audioRoute() : language.text(
                "Default", "Predeterminado", "Predefinito"
            );
        routeTitle.setText(language.text("Audio Route: ", "Salida de audio: ", "Uscita audio: ") + activeName);
        routeButtonsContainer.removeAllViews();

        if (latestEndpoints == null || latestEndpoints.isEmpty()) {
            Button usbFallback = styledButton(language.text("USB Headset", "Auriculares USB", "Cuffie USB"), Color.parseColor("#2A303D"));
            usbFallback.setOnClickListener(v -> controller.executeAudioRouteAsync(() ->
                controller.routeAudio(PhoneLineAudioRouteSelector.ROUTE_USB_HEADSET, true)
            ));
            routeButtonsContainer.addView(usbFallback, wrapParams(0, 0));
            return;
        }

        for (PhoneLineAudioRouteSelector.EndpointInfo ep : latestEndpoints) {
            boolean selected = latestActiveEndpoint != null && ep.id().equals(latestActiveEndpoint.id());
            String label = !ep.name().isBlank() ? ep.name() : ep.type();
            Button btn = styledButton(
                label,
                selected ? Color.parseColor("#DB2777") : Color.parseColor("#2A303D")
            );
            btn.setTextSize(12f);
            btn.setOnClickListener(v -> controller.executeAudioRouteAsync(() ->
                controller.selectEndpointById(ep.id(), true)
            ));
            LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
                0, dp(42), 1f
            );
            lp.setMargins(dp(3), 0, dp(3), 0);
            routeButtonsContainer.addView(btn, lp);
        }
    }

    private void updateTimers() {
        long now = System.currentTimeMillis();
        if (latestCall != null
                && PhoneLineCallState.STATE_ACTIVE.equals(latestCall.state())
                && latestCall.connectTimeMillis() > 0L) {
            long secs = Math.max(0L, now - latestCall.connectTimeMillis()) / 1000L;
            timerText.setText(String.format(Locale.US, "%02d:%02d", secs / 60L, secs % 60L));
            timerText.setVisibility(View.VISIBLE);
        } else {
            timerText.setVisibility(View.GONE);
        }

        if (latestCall != null
                && latestAutoAnswer != null
                && latestAutoAnswer.scheduledForEpochMs() != null
                && latestCall.callId() != null
                && latestCall.callId().equals(latestAutoAnswer.pendingCallId())) {
            double rem = Math.max(0L, latestAutoAnswer.scheduledForEpochMs() - now) / 1000.0;
            autoAnswerText.setText(String.format(switch (language) {
                case EN -> Locale.US;
                case ES -> Locale.forLanguageTag("es-ES");
                case IT -> Locale.ITALY;
            },
                language.text("Auto-answer in %.1fs", "Respuesta automática en %.1f s", "Risposta automatica tra %.1f s"), rem));
            autoAnswerBanner.setVisibility(View.VISIBLE);
        } else {
            autoAnswerBanner.setVisibility(View.GONE);
        }
    }

    private void sendManualDtmf(char digit) {
        String callId = latestCall != null ? latestCall.callId() : null;
        dtmfHistory.append(digit);
        dtmfDisplay.setText("DTMF: " + dtmfHistory);
        controller.executeDtmfAsync(callId, String.valueOf(digit), 100, false, () -> true, result -> {});
    }

    private void scheduleAutoClose() {
        if (autoCloseScheduled) return;
        autoCloseScheduled = true;
        mainHandler.postDelayed(autoCloseRunnable, AUTO_CLOSE_DELAY_MS);
    }

    private Button styledButton(String label, int color) {
        Button button = new Button(this);
        button.setText(label);
        button.setAllCaps(false);
        button.setTextColor(Color.WHITE);
        button.setTypeface(Typeface.DEFAULT_BOLD);
        button.setBackground(pillBackground(color, dp(12)));
        button.setPadding(dp(14), dp(8), dp(14), dp(8));
        return button;
    }

    private static GradientDrawable pillBackground(int color, int radiusPx) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(radiusPx);
        return drawable;
    }

    private LinearLayout.LayoutParams wrapParams(int topPx, int bottomPx) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.WRAP_CONTENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(0, topPx, 0, bottomPx);
        return lp;
    }

    private LinearLayout.LayoutParams matchWidthParams(int topPx, int bottomPx) {
        LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            LinearLayout.LayoutParams.WRAP_CONTENT
        );
        lp.setMargins(0, topPx, 0, bottomPx);
        return lp;
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }
}
