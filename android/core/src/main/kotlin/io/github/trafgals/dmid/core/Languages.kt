package io.github.trafgals.dmid.core

/** Which sound track and which subtitles a film begins with. The same as in lib/dmid/page/tracks.js. */
object Languages {
	/** Whether "pt-BR" and "pt" are, for whoever listens or reads. */
	fun same(a: String, b: String) = a.substringBefore('-').equals(b.substringBefore('-'), ignoreCase = true)

	/**
	 * The numbers of both, going by the languages that somebody has chosen before; -1 stands for no subtitles. [sounds] are the
	 * languages of the sound tracks, empty where that is not known. With those of [texts] there is whether the subtitles are only
	 * for what is foreign in a film in that language. [sound] and [text] are what was chosen, or null, and [text] can be empty for
	 * none at all.
	 */
	fun wanted(sounds: List<String>, texts: List<Pair<String, Boolean>>, sound: String?, text: String?): Pair<Int, Int> {
		val hears = if(sound.isNullOrEmpty()) 0 else sounds.indexOfFirst { it.isNotEmpty() && same(it, sound) }.coerceAtLeast(0)
		fun find(language: String, forced: Boolean) = texts.indexOfFirst { it.second == forced && same(it.first, language) }
		val reads = if(text.isNullOrEmpty()) -1 else find(text, false); val spoken = sounds.getOrNull(hears).orEmpty()
		// What is needed to understand the rest, such as signs
		return Pair(hears, if(reads < 0 && spoken.isNotEmpty()) find(spoken, true) else reads)
	}
}
