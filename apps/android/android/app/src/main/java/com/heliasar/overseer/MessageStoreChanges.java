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
        if (PhoneTexts.available(context)) sync(context, TEXTS);
        sync(context, CONTACTS);
    }

    private static void sync(Context context, int store) {
        boolean texts = store == TEXTS;
        // Android can hold back work that is not urgent for minutes, and somebody may wait for a text.
        HandoffWorker.enqueue(context, texts ? PhoneTexts.SYNC : PhoneContacts.SYNC, texts);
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
        sync(this, params.getJobId());
        return false;
    }

    @Override public boolean onStopJob(JobParameters params) { return false; }
}
