package com.heliasar.overseer;

oneway interface IPhoneLinePreciseCallCallback {
    void onPreciseCallStateChanged(int ringingState, int foregroundState, int backgroundState);
}
