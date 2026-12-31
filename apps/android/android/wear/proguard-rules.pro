# Stack traces in problem reports stay readable. The size comes from what is left out.
-dontobfuscate

# WebRTC's native code finds its Java side by name.
-keep class livekit.org.webrtc.** { *; }
-keep class livekit.org.jni_zero.** { *; }
# The WebRTC package refers to this one without having it.
-dontwarn livekit.org.jni_zero.JniZeroJni
