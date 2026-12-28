package com.heliasar.overseer;

import android.content.Context;
import android.content.res.Configuration;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.ViewStructure;
import android.view.autofill.AutofillValue;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.function.Consumer;

/** Keeps the field and both actions together even with a landscape keyboard open. */
final class PairingCodeView extends LinearLayout {
    private final TextView title;
    private final EditText input;

    PairingCodeView(Context context, Runnable cancel, Consumer<String> connect) {
        super(context);
        int inset = Math.round(16 * getResources().getDisplayMetrics().density);
        setPadding(inset, inset / 2, inset, inset / 2);
        setGravity(Gravity.END | Gravity.CENTER_VERTICAL);
        setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        setImportantForContentCapture(IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);

        title = new TextView(context);
        title.setText("Enter pairing code");
        title.setTextAppearance(android.R.style.TextAppearance_Material_Title);
        title.setPadding(0, inset / 2, 0, inset / 2);
        addView(title, LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT);

        // Android can request autofill for an EditText marked unimportant. Opt out of
        // the field type as well, including explicit requests for the view structure.
        input = new EditText(context) {
            @Override public int getAutofillType() { return AUTOFILL_TYPE_NONE; }
            @Override public AutofillValue getAutofillValue() { return null; }
            @Override public void onProvideAutofillStructure(ViewStructure structure, int flags) {}
        };
        input.setHint("Pairing code");
        input.setSingleLine(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        input.setImeOptions(EditorInfo.IME_ACTION_DONE | EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
            | EditorInfo.IME_FLAG_NO_EXTRACT_UI | EditorInfo.IME_FLAG_NO_FULLSCREEN);
        input.setImportantForAutofill(IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS);
        input.setImportantForContentCapture(IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS);
        input.setSaveEnabled(false);
        addView(input);

        LinearLayout actions = new LinearLayout(context);
        actions.addView(action("Cancel", cancel));
        Button submit = action("Connect", () -> connect.accept(takeCode()));
        actions.addView(submit);
        addView(actions, LayoutParams.WRAP_CONTENT, LayoutParams.WRAP_CONTENT);
        input.setOnEditorActionListener((view, action, event) -> {
            if (action == EditorInfo.IME_ACTION_DONE || (event != null
                    && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN)) {
                return submit.performClick();
            }
            return false;
        });
        arrange(getResources().getConfiguration());
    }

    private Button action(String label, Runnable onClick) {
        Button button = new Button(getContext(), null, android.R.attr.borderlessButtonStyle);
        button.setText(label);
        button.setTextColor(input.getCurrentTextColor());
        button.setOnClickListener(v -> onClick.run());
        return button;
    }

    @Override protected void onConfigurationChanged(Configuration configuration) {
        super.onConfigurationChanged(configuration);
        arrange(configuration);
    }

    private void arrange(Configuration configuration) {
        boolean landscape = configuration.orientation == Configuration.ORIENTATION_LANDSCAPE;
        title.setVisibility(landscape ? GONE : VISIBLE);
        setOrientation(landscape ? HORIZONTAL : VERTICAL);
        input.setLayoutParams(landscape
            ? new LayoutParams(0, LayoutParams.WRAP_CONTENT, 1)
            : new LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.WRAP_CONTENT));
    }

    void focusCode() {
        input.requestFocus();
    }

    private String takeCode() {
        String code = input.getText().toString();
        clear();
        return code;
    }

    void clear() {
        input.getText().clear();
    }
}
