package com.heliasar.overseer;

import android.os.ParcelFileDescriptor;

interface IPhoneLineNativeAudioService {
    String probeCapabilities();
    String startDuplex(in ParcelFileDescriptor rxWriteFd, in ParcelFileDescriptor txReadFd, int sampleRate);
    void stopDuplex();
    void destroy();
}
