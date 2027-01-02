package com.heliasar.overseer;

import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioTrack;
import java.util.Random;

/**
 * The countdown and the shutter, for people who cannot see the screen. They go where the call goes and take
 * no audio focus, so the conversation is neither paused nor turned down.
 */
final class PhotoSounds {
    private static final int RATE = 24_000;

    private final AudioTrack tick = track(tone(880, 0.09));
    private final AudioTrack last = track(tone(1_320, 0.16));
    private final AudioTrack shutter = track(click());

    void tick(boolean isLast) { play(isLast ? last : tick); }

    void shutter() { play(shutter); }

    void release() {
        tick.release();
        last.release();
        shutter.release();
    }

    private static void play(AudioTrack sound) {
        try {
            // A static track starts again only after it was stopped.
            sound.stop();
            sound.reloadStaticData();
            sound.play();
        } catch (IllegalStateException silent) {
            // The picture matters more than its sound.
        }
    }

    private static AudioTrack track(short[] samples) {
        AudioTrack track = new AudioTrack(
            new AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION_SIGNALLING)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION).build(),
            new AudioFormat.Builder().setSampleRate(RATE).setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build(),
            samples.length * 2, AudioTrack.MODE_STATIC, AudioManager.AUDIO_SESSION_ID_GENERATE);
        track.write(samples, 0, samples.length);
        return track;
    }

    private static short[] tone(double hertz, double seconds) {
        short[] samples = new short[(int) (RATE * seconds)];
        for (int i = 0; i < samples.length; i++) {
            // Without a slope at both ends it would crackle.
            double edge = Math.min(1, Math.min(i, samples.length - 1 - i) / (RATE * 0.008));
            samples[i] = (short) (edge * 0.6 * Short.MAX_VALUE * Math.sin(2 * Math.PI * hertz * i / RATE));
        }
        return samples;
    }

    /** The curtain opens, and closes again. */
    private static short[] click() {
        short[] samples = new short[(int) (RATE * 0.13)];
        var noise = new Random(1);
        for (int i = 0; i < samples.length; i++) {
            double now = (double) i / RATE;
            double loud = Math.exp(-now * 90) + (now < 0.06 ? 0 : 0.8 * Math.exp(-(now - 0.06) * 70));
            samples[i] = (short) (Math.min(1, loud) * 0.7 * Short.MAX_VALUE * (noise.nextDouble() * 2 - 1));
        }
        return samples;
    }
}
