package io.github.trafgals.dmid.core

/**
 * Decides when the film fills the screen: on a phone that is held sideways, or when the viewer wants it. [wide] tells
 * whether the film is wider than high. [change] is called when [on] has changed.
 */
class FullScreen(private val window: Window, private val wide: () -> Boolean, private val change: () -> Unit) {
	/** How the screen may be turned. */
	enum class Way { ANY, SIDEWAYS, UPRIGHT }
	interface Window {
		val sideways: Boolean
		/** Small enough for people to turn it. */
		val phone: Boolean
		/** Too low for anything besides the film. */
		val low: Boolean
		fun turn(way: Way)
	}

	var on = window.sideways && window.low
		private set
	/** What the viewer has chosen. Null for whatever suits the phone. */
	private var wish: Boolean? = null
	private var way = Way.ANY

	private fun turn(new: Way) {
		if(way == new) return
		way = new
		window.turn(new)
	}

	fun toggle() = if(on) leave() else enter()
	private fun enter() {
		wish = true
		// It may still be turning back.
		if(window.phone && wide() && (!window.sideways || way == Way.UPRIGHT)) turn(Way.SIDEWAYS)
		decide()
	}
	fun leave() {
		val turned = window.phone && window.sideways
		wish = if(turned) false else null
		// Until it is sideways, it may still be on its way there.
		turn(if(turned) Way.UPRIGHT else Way.ANY)
		decide()
	}

	/** To be called when the window has another shape. */
	fun decide() {
		if(wish == false && !window.sideways) wish = null
		val new = wish ?: (window.sideways && window.low)
		if(new == on) return
		on = new
		change()
	}

	/** After a button has turned the picture, the phone decides again as soon as it is held that way. */
	fun held(degrees: Int) {
		val lying = degrees % 180 in 60..120; val upright = degrees % 180 !in 30..150
		if(way == Way.ANY || !(if(way == Way.SIDEWAYS) lying else upright)) return
		wish = null
		turn(Way.ANY)
	}
}
