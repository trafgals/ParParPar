package io.github.trafgals.dmid.core

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class QueueTest {
	/** cubic reviews 5058286392 and 5058286522: after some hundred songs it was over. */
	@Test fun aLongListPlaysToItsEnd() {
		for(size in listOf(1, 100, 400, 401, 1203, 9000)) for(begin in setOf(0, size / 2, size - 1)) {
			var queue = Queue.around(begin, size).toList(); var at = queue.indexOf(begin); val heard = mutableListOf(queue[at])
			while(at + 1 < queue.size) {
				at++
				heard += queue[at]
				if(queue.last() < size - 1 && Queue.ends(at, queue.size)) {
					val more = Queue.more(at, queue.last(), size)
					queue = (queue + more.new).drop(more.gone)
					at -= more.gone
					assertEquals("what plays stays", heard.last(), queue[at])
				}
				assertTrue("$at of ${queue.size}", queue.size <= 2 * Queue.BEHIND + Queue.AHEAD + 1 && (at >= Queue.BEHIND || queue.first() == 0))
			}
			assertEquals((begin until size).toList(), heard)
		}
	}
}
