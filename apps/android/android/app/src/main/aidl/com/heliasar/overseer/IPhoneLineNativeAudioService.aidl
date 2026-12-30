package com.heliasar.overseer;

import android.os.ParcelFileDescriptor;
import com.heliasar.overseer.IPhoneLinePreciseCallCallback;

interface IPhoneLineNativeAudioService {
    String probeCapabilities();
    String startDuplex(
        in ParcelFileDescriptor rxWriteFd,
        in ParcelFileDescriptor txReadFd,
        int sampleRate,
        boolean allowBluetoothListenIn
    );
    void stopDuplex();
    void stopDuplexForTakeOver();
    String registerPreciseCallCallback(IPhoneLinePreciseCallCallback callback);
    void unregisterPreciseCallCallback();
    String placeCallPrivileged(String e164PhoneNumber, String callToken);
    String allowOngoingCallAccess();
    String endCallPrivileged();
    void destroy();
}
