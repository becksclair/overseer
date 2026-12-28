package com.heliasar.overseer;

import android.app.job.JobInfo;
import android.app.job.JobParameters;
import android.app.job.JobScheduler;
import android.app.job.JobService;
import android.content.ComponentName;
import android.content.Context;
import android.provider.CalendarContract;

/** A content trigger is one-shot. Re-arm it before reading, even while the phone is offline. */
public final class CalendarChanges extends JobService {
    private static final int WATCH = 1;

    static void sync(Context context) {
        JobScheduler jobs = context.getSystemService(JobScheduler.class).forNamespace("shared-calendar");
        if (SecureCredentialPlugin.hasStoredEnrollment(context) && CallCalendar.enabled(context)) {
            jobs.schedule(new JobInfo.Builder(WATCH, new ComponentName(context, CalendarChanges.class))
                .addTriggerContentUri(new JobInfo.TriggerContentUri(CalendarContract.CONTENT_URI,
                    JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS))
                .build());
        } else {
            jobs.cancel(WATCH);
        }
        HandoffWorker.enqueue(context, PhoneReading.CALENDAR, false);
    }

    @Override public boolean onStartJob(JobParameters params) {
        sync(this);
        return false;
    }

    @Override public boolean onStopJob(JobParameters params) { return false; }
}
