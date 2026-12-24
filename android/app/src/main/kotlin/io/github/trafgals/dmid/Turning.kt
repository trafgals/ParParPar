package io.github.trafgals.dmid

import android.app.Activity
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.provider.Settings
import android.view.OrientationEventListener
import io.github.trafgals.dmid.core.FullScreen

/** The screen of the player. [held] is told how the phone is held, in degrees, while something depends on it. */
class Turning(private val activity: Activity, private val held: (Int) -> Unit) : FullScreen.Window {
	private val now: Configuration get() = activity.resources.configuration
	override val sideways get() = now.orientation == Configuration.ORIENTATION_LANDSCAPE
	override val phone get() = now.smallestScreenWidthDp < 600
	override val low get() = now.screenHeightDp < 480

	private var way = FullScreen.Way.ANY
	private val sensor = object : OrientationEventListener(activity) {
		override fun onOrientationChanged(degrees: Int) {
			if(degrees != ORIENTATION_UNKNOWN && Settings.System.getInt(activity.contentResolver, Settings.System.ACCELEROMETER_ROTATION, 0) != 0) held(degrees)
		}
	}
	override fun turn(way: FullScreen.Way) {
		this.way = way
		activity.requestedOrientation = when(way) {
			FullScreen.Way.ANY -> ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
			FullScreen.Way.SIDEWAYS -> ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
			FullScreen.Way.UPRIGHT -> ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT
		}
		if(way == FullScreen.Way.ANY) rest() else wake()
	}

	/** Nobody has to know how the phone is held while the app cannot be seen. */
	fun rest() = sensor.disable()
	fun wake() { if(way != FullScreen.Way.ANY) sensor.enable() }
}
