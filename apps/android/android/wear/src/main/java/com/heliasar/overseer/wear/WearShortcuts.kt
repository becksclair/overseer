package com.heliasar.overseer.wear

import android.app.PendingIntent
import android.content.Intent
import android.graphics.drawable.Icon
import androidx.wear.watchface.complications.data.ComplicationData
import androidx.wear.watchface.complications.data.ComplicationType
import androidx.wear.watchface.complications.data.LongTextComplicationData
import androidx.wear.watchface.complications.data.MonochromaticImage
import androidx.wear.watchface.complications.data.MonochromaticImageComplicationData
import androidx.wear.watchface.complications.data.PlainComplicationText
import androidx.wear.watchface.complications.data.ShortTextComplicationData
import androidx.wear.watchface.complications.data.SmallImage
import androidx.wear.watchface.complications.data.SmallImageComplicationData
import androidx.wear.watchface.complications.data.SmallImageType
import androidx.wear.watchface.complications.datasource.ComplicationDataSourceService
import androidx.wear.watchface.complications.datasource.ComplicationRequest

/** What a tap on the watch face opens. */
internal enum class WearShortcut(val action: String) {
    DICTATE("com.heliasar.overseer.wear.DICTATE"),
    MESSAGES("com.heliasar.overseer.wear.MESSAGES");

    companion object {
        /** Android hands an old intent over again when it restores the activity. Only a new tap counts. */
        fun from(action: String?, launchedFromHistory: Boolean, recreatedFromSavedState: Boolean): WearShortcut? =
            if (launchedFromHistory || recreatedFromSavedState) null else entries.find { it.action == action }
    }
}

/** A fixed icon and name for the watch face, which never asks for an update. A short text has room for 7 letters. */
abstract class ShortcutComplication internal constructor(
    private val shortcut: WearShortcut, private val label: Int, private val shortLabel: Int, private val icon: Int,
) : ComplicationDataSourceService() {
    override fun onComplicationRequest(request: ComplicationRequest, listener: ComplicationRequestListener) {
        val tap = PendingIntent.getActivity(
            this, 0, Intent(this, WearActivity::class.java).setAction(shortcut.action)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
            PendingIntent.FLAG_IMMUTABLE,
        )
        listener.onComplicationData(data(request.complicationType, tap))
    }

    override fun getPreviewData(type: ComplicationType): ComplicationData? = data(type, null)

    private fun data(type: ComplicationType, tap: PendingIntent?): ComplicationData? {
        val name = PlainComplicationText.Builder(getString(label)).build()
        val shortName = PlainComplicationText.Builder(getString(shortLabel)).build()
        val image = Icon.createWithResource(this, icon)
        val tinted = MonochromaticImage.Builder(image).build()
        return when (type) {
            ComplicationType.MONOCHROMATIC_IMAGE ->
                MonochromaticImageComplicationData.Builder(tinted, name).setTapAction(tap).build()
            ComplicationType.SHORT_TEXT ->
                ShortTextComplicationData.Builder(shortName, name).setMonochromaticImage(tinted).setTapAction(tap).build()
            ComplicationType.SMALL_IMAGE -> SmallImageComplicationData.Builder(
                SmallImage.Builder(image, SmallImageType.ICON).setAmbientImage(image).build(), name,
            ).setTapAction(tap).build()
            ComplicationType.LONG_TEXT ->
                LongTextComplicationData.Builder(name, name).setMonochromaticImage(tinted).setTapAction(tap).build()
            else -> null
        }
    }
}

class DictateComplication :
    ShortcutComplication(WearShortcut.DICTATE, R.string.dictate, R.string.dictate, R.drawable.ic_dictate)

class MessagesComplication :
    ShortcutComplication(WearShortcut.MESSAGES, R.string.messages, R.string.messages_short, R.drawable.ic_chat_messages)
