package io.github.trafgals.dmid.core

/** What a server still has of an upload. */
class Health private constructor(
	/** How many articles it was, and how many of them are gone. */
	val articles: Int, val missing: Int,
	/** The parts of the file, as ranges of bytes, that cannot be rebuilt. All the others can be read. */
	val lost: List<LongRange>
) {
	companion object {
		/** Asks for every article, without loading any. An exception means that nothing is certain. */
		fun check(link: Link, pool: Pool, times: Times = Times(), wanted: () -> Boolean = { true }, progress: (Progress) -> Unit = {}): Health {
			val layout = Layout(link); val tell = Teller(progress)
			val placer = Placer(link, pool, null, ASK, times, Hands(wanted), tell)
			val size = (0 until layout.articles).sumOf { layout.articleLength(it).toLong() }
			tell.begin(Phase.CHECKING, 0, size)
			var missing = IntArray(layout.articles) { it }
			for(a in 0 until MAX_ATTEMPTS)
				missing = placer.missing(missing, { placer.sealer.messageId(layout.type(it), layout.index(it), a) }) { tell.add(layout.articleLength(it).toLong()) }
			tell.begin(Phase.CHECKING, size, size)

			val lost = missing.groupBy { layout.index(it) / if(layout.type(it) == 'd') link.groupData else link.groupRepair }.values.flatMap { group ->
				val data = group.filter { layout.type(it) == 'd' }
				if(data.size > link.groupRepair - (group.size - data.size)) data else emptyList()
			}
			return Health(layout.articles, missing.size, layout.ranges(lost))
		}
	}
}
