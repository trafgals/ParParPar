package io.github.trafgals.dmid

import android.app.Activity
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.provider.Settings
import android.view.OrientationEventListener

/**
 * Decides when the film fills the screen: on a phone that is held sideways, or when the viewer wants it. [wide] tells
 * whether the film is wider than high. [change] is called when [on] has changed.
 */
class FullScreen(private val activity: Activity, private val wide: () -> Boolean, private val change: () -> Unit) {
	var on = false
		private set
	/** What the viewer has chosen. Null for whatever suits the phone. */
	private var wish: Boolean? = null
	private var asked = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED

	private val now: Configuration get() = activity.resources.configuration
	private val sideways get() = now.orientation == Configuration.ORIENTATION_LANDSCAPE
	private val phone get() = now.smallestScreenWidthDp < 600

	/** After a button has turned the picture, the phone decides again as soon as it is held that way. */
	private val sensor = object : OrientationEventListener(activity) {
		override fun onOrientationChanged(degrees: Int) {
			if(degrees == ORIENTATION_UNKNOWN || Settings.System.getInt(activity.contentResolver, Settings.System.ACCELEROMETER_ROTATION, 0) == 0) return
			val lying = degrees % 180 in 60..120; val upright = degrees % 180 !in 30..150
			if(if(asked == ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE) !lying else !upright) return
			wish = null
			ask(ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED)
		}
	}

	private fun ask(orientation: Int) {
		if(asked == orientation) return
		asked = orientation
		activity.requestedOrientation = orientation
		if(orientation == ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED) sensor.disable() else sensor.enable()
	}

	fun toggle() = if(on) leave() else enter()
	private fun enter() {
		wish = true
		if(phone && wide() && !sideways) ask(ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE)
		decide()
	}
	fun leave() {
		wish = if(phone && sideways) false else null
		if(phone && sideways) ask(ActivityInfo.SCREEN_ORIENTATION_USER_PORTRAIT)
		decide()
	}

	/** To be called when the window has another shape. */
	fun decide() {
		if(wish == false && !sideways) wish = null
		// Below 480dp there would be no room for anything besides the film.
		val new = wish ?: (sideways && now.screenHeightDp < 480)
		if(new == on) return
		on = new
		change()
	}

	/** Nobody has to know how the phone is held while the app cannot be seen. */
	fun rest() = sensor.disable()
	fun wake() { if(asked != ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED) sensor.enable() }
}
