package com.heliasar.overseer;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.net.Uri;
import android.provider.ContactsContract;
import android.provider.Telephony;

/**
 * Finds a change of the address book, and a text that was saved long after it arrived. A trigger
 * works once. The saved work that it starts sets it again before it reads, so neither a change nor
 * an app that Android ends in between is missed.
 */
public final class MessageStoreChanges extends JobService {
    static final int TEXTS = 1;
    static final int CONTACTS = 2;
    /** An account that syncs changes many contacts one after another. */
    private static final long SETTLE_MS = 5_000;
    private static final long LIMIT_MS = 60_000;

    static void sync(Context context) {
        watch(context);
        // A computer that was just paired, and one that the owner took something from, hear of it.
        if (PhoneTexts.available(context)) HandoffWorker.enqueue(context, PhoneTexts.SYNC, false);
        HandoffWorker.enqueue(context, PhoneContacts.SYNC, false);
        HandoffWorker.enqueue(context, PhoneMedia.SYNC, false);
    }

    /** The owner may come back from Android's settings. What is off was already said to be. */
    static void resumed(Context context) {
        watch(context);
        if (PhoneTexts.available(context) && PhoneTexts.wanted(context))
            HandoffWorker.enqueue(context, PhoneTexts.SYNC, false);
        if (PhoneContacts.wanted(context)) HandoffWorker.enqueue(context, PhoneContacts.SYNC, false);
        // Saving a file needs no permission, so the computer hears of a phone that shares nothing too.
        HandoffWorker.enqueue(context, PhoneMedia.SYNC, false);
    }

    /** Here and not only in the saved work, which needs a pairing and waits for a network. */
    private static void watch(Context context) {
        boolean paired = SecureCredentialPlugin.hasStoredEnrollment(context);
        PhoneTexts.start(context);
        watch(context, TEXTS, paired && PhoneTexts.active(context));
        watch(context, CONTACTS, paired && PhoneContacts.active(context));
    }

    static void watch(Context context, int store, boolean active) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class).forNamespace("shared-messages");
        if (!active) {
            jobs.cancel(store);
            return;
        }
        Uri uri = store == TEXTS ? Telephony.Sms.CONTENT_URI : ContactsContract.AUTHORITY_URI;
        JobInfo.Builder job = new JobInfo.Builder(store, new ComponentName(context, MessageStoreChanges.class))
            .addTriggerContentUri(new JobInfo.TriggerContentUri(uri,
                JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS));
        if (store == CONTACTS) job.setTriggerContentUpdateDelay(SETTLE_MS).setTriggerContentMaxDelay(LIMIT_MS);
        jobs.schedule(job.build());
    }

    @Override public boolean onStartJob(JobParameters params) {
        boolean texts = params.getJobId() == TEXTS;
        // Android can hold back work that is not urgent for minutes, and somebody may wait for a text.
        HandoffWorker.enqueue(this, texts ? PhoneTexts.SYNC : PhoneContacts.SYNC, texts);
        return false;
    }

    @Override public boolean onStopJob(JobParameters params) { return false; }
}
