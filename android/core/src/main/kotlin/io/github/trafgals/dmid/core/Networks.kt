package io.github.trafgals.dmid.core

/** The networks that the phone has had. What did not work on one of them may well work on the next. */
class Networks {
	@Volatile private var number = 0

	/** There is another one, or it has turned out that the one there is leads somewhere. */
	fun next() { number++ }

	/** Something that can fail for want of a network. Except for [begin], this and [next] are for one thread only. */
	inner class Comeback {
		@Volatile private var triedOn = number
		private var again: (() -> Unit)? = null

		/** A try begins. However late it fails, that says nothing about a network that has come in the meantime. */
		fun begin() { triedOn = number }

		/** What to do as soon as there is another network than the one that the last try began on, which may be now. Once for each. */
		fun plan(again: () -> Unit) {
			this.again = again
			check()
		}
		/** Has to be called when there may be another one. */
		fun check() {
			val work = again ?: return; val now = number
			if(triedOn == now) return
			triedOn = now
			again = null
			work()
		}
		/** Somebody has done it, or it is not needed any more. */
		fun forget() { again = null }
	}
}
