package io.github.trafgals.dmid.core

import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.Random
import java.util.TreeMap
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Extra rows, without a server. The same tests as in test/dmid-unit.js. */
class RowsTest {
	private val dir = Files.createTempDirectory("dmid-rows").toFile()
	@After fun clean() { dir.deleteRecursively() }

	/** A link for so many groups, the last of which is short. */
	private fun link(groups: Int, chunk: Int = 1024, data: Int = 4, repair: Int = 2, last: Long = 1024L + 333) =
		Link.create((groups - 1L) * data * chunk + last, "", Shape(chunk, data, repair))
	private fun sha256(vararg all: ByteArray) = MessageDigest.getInstance("SHA-256").run { all.forEach(::update); digest().joinToString("") { "%02x".format(it) } }
	private fun random(size: Int, random: Random = Random()) = ByteArray(size).also(random::nextBytes)

	/** All articles of an upload, by their numbers. */
	private class Whole(val layout: Layout, val data: ByteArray, val rows: Map<Int, ByteArray>) {
		private val repair = HashMap<Int, Mixer>()
		operator fun get(n: Int): ByteArray = when(layout.type(n)) {
			'd' -> data.copyOfRange(n * layout.chunkSize, n * layout.chunkSize + layout.chunkLength(n))
			'p' -> ByteArray(layout.articleLength(n)).also { out ->
				val g = layout.line(n)
				repair.getOrPut(g) { Repair.parity(layout.groupData, layout.groupRepair, out.size).apply { for(j in 0 until layout.groupCount(g)) get(layout.at(g, j)).let { add(j, it, 0, it.size) } } }
					.copy(layout.column(n) - layout.groupData, out, 0)
			}
			else -> rows.getValue(n)
		}
	}
	private fun numbers(layout: Layout) = (layout.groups until layout.lines).flatMap { line -> (0 until layout.groupData + layout.groupRepair).map { layout.at(line, it) } }.filter { it >= 0 }
	private fun RowsFile.fill(set: Int, layout: Layout, data: ByteArray, memory: Long = 1L shl 24) = make(set, memory) { group, column, count, to ->
		val from = layout.at(group, column) * layout.chunkSize
		minOf(count * layout.chunkSize, data.size - from).also { System.arraycopy(data, from, to, 0, it) }
	}
	private fun whole(layout: Layout, data: ByteArray, from: ByteArray = data, memory: Long = 1L shl 24): Whole {
		val file = File(dir, "rows").apply { delete() }
		return RowsFile(file, layout).use { rows ->
			for(set in 0 until layout.sets) {
				assertTrue(!rows.isMade(set))
				rows.fill(set, layout, from, memory)
				assertTrue(rows.isMade(set))
			}
			Whole(layout, data, numbers(layout).associateWith { n -> ByteArray(layout.articleLength(n)).also { rows.read(n, it, 0) } })
		}
	}

	@Test fun everyArticleHasOnePlaceInTheTableAndEveryLineOneInItsSet() {
		for(groups in listOf(1, 9, 10, 399, 400, 401, 803, 1201)) for(repair in listOf(0, 2)) {
			val link = link(groups, repair = repair); val l = Layout(link, 3); val plain = Layout(link)
			assertEquals(listOf(groups, (groups + 399) / 400), listOf(l.groups, l.sets))
			val seen = ArrayList<Int>()
			for(line in 0 until l.lines) for(column in 0 until l.groupData + l.groupRepair) {
				val n = l.at(line, column)
				if(n < 0) assertTrue("$line $column", column in l.groupCount(line) until l.groupData)
				else {
					seen.add(n)
					assertEquals(listOf(line, column), listOf(l.line(n), l.column(n)))
					assertEquals(n, l.number(l.type(n), l.index(n)))
					assertTrue(l.has(l.type(n), l.index(n)))
				}
			}
			assertEquals((0 until l.articles).toList(), seen.sorted())
			for(n in 0 until plain.articles) assertEquals(listOf(plain.type(n), plain.index(n), plain.articleLength(n)), listOf(l.type(n), l.index(n), l.articleLength(n)))
			for((type, index) in listOf('d' to l.chunks, 'p' to groups * repair, 'x' to 3 * l.sets * 4, 'y' to 3 * l.sets * repair)) assertTrue("$type$index", !l.has(type, index))
			if(groups == 1) assertTrue(!l.has('x', 2)) // there are only two columns
			val lines = ArrayList<Int>()
			for(set in 0 until l.sets) for(place in 0 until l.setSize + 3) {
				val line = l.lineAt(set, place)
				if(line < 0) assertEquals(l.setSize - 1, place)
				else {
					lines.add(line)
					assertEquals(listOf(set, place), listOf(l.setOf(line), l.place(line)))
				}
			}
			assertEquals((0 until l.lines).toList(), lines.sorted())
		}
		assertEquals(listOf(0, 0, 1, 1, 2, 4, 3, 3, 4), listOf(1, 9, 10, 100, 101, 400, 401, 803, 10173).map { Layout(link(it)).usualRows })
	}

	@Test fun rowsMatchTheTestVector() {
		val v = JSONObject(File("../../test/fixtures/dmid-vectors.json").readText()).getJSONObject("rows")
		val link = Link.parse(v.getString("link")); val layout = Layout(link, v.getInt("rows")); val sealer = Sealer(link)
		assertEquals(listOf(v.getInt("sets"), v.getInt("setSize"), v.getInt("rows")), listOf(layout.sets, layout.setSize, Layout(link).usualRows))
		val hash = MessageDigest.getInstance("SHA-256")
		val data = ByteArray(link.length.toInt()).also { for(at in it.indices step 32) hash.digest("${at / 32}".toByteArray()).copyInto(it, at, 0, minOf(32, it.size - at)) }
		assertEquals(v.getString("fileSha256"), sha256(data))
		val whole = whole(layout, data); val articles = v.getJSONArray("articles")
		for(i in 0 until articles.length()) articles.getJSONObject(i).run {
			val type = getString("type")[0]; val index = getInt("index"); val plain = whole[layout.number(type, index)]
			assertEquals(getInt("length"), plain.size)
			assertEquals("$type$index", getString("plainSha256"), sha256(plain))
			assertEquals("$type$index", getString("sealedSha256"), sha256(sealer.seal(type, index, plain)))
		}
		val ids = v.getJSONArray("messageIds")
		for(i in 0 until ids.length()) ids.getJSONObject(i).run { assertEquals(getString("id"), sealer.messageId(getString("type")[0], getInt("index"), getInt("attempt"))) }
		assertEquals(v.getJSONObject("all").getString("plainSha256"), sha256(*(listOf('x', 'y').flatMap { type -> List(18) { whole[layout.number(type, it)] } }).toTypedArray()))
	}

	@Test fun rowsAreTheSameWithAnyAmountOfMemory() {
		for(link in listOf(link(12), link(12, data = 1, last = 5), link(405, data = 2, last = 3), link(10, chunk = 1 shl 18, data = 3, last = (1 shl 18) - 5L), link(12, repair = 5), link(1, last = 777))) {
			val layout = Layout(link, 2); val data = random(link.length.toInt()); val all = whole(layout, data)
			for(memory in listOf(1L, 8L * link.chunkSize, 13L * link.chunkSize)) {
				val again = whole(layout, data, memory = memory)
				for(n in numbers(layout)) assertArrayEquals("${layout.type(n)}${layout.index(n)} with $memory", all[n], again[n])
			}
		}
	}

	@Test fun rowsAreMadeAgainIfTheirFileIsAnotherOne() {
		val layout = Layout(link(803), 2); val data = random((802 * 4 + 1) * 1024 + 333); val file = File(dir, "half")
		RowsFile(file, layout).use { it.fill(1, layout, data) }
		RowsFile(file, layout).use { rows -> assertEquals(listOf(false, true, false), List(3, rows::isMade)) }
		// It was deleted, or cut off, or it is about another number of rows: nothing that was noted counts any more.
		for(change in listOf<() -> Unit>({ file.delete() }, { file.writeBytes(file.readBytes().copyOf(5000)) }, { RowsFile(file, Layout(link(803), 3)).close() })) {
			RowsFile(file, layout).use { it.fill(0, layout, data) }
			change()
			RowsFile(file, layout).use { rows -> assertEquals(listOf(false, false, false), List(3, rows::isMade)) }
		}
	}

	/** All that a step can calculate. */
	private fun Step.all(content: (Int) -> ByteArray): List<ByteArray> {
		val asked = java.util.Collections.synchronizedSet(HashSet<Int>()); val found = ArrayList<ByteArray>()
		take(lost, 1 shl 20, 3, Hands { true }, { n, _ -> asked.add(n); content(n) }) { n, data ->
			assertEquals(lost[found.size], n)
			found.add(data.copyOf(layout.articleLength(n)))
		}
		assertEquals(needs.toSet(), asked)
		return found
	}

	@Test fun whateverCanBeBroughtBackIsInAnOrderThatWorks() {
		var complete = 0; var partly = 0; val first = Random().nextInt(1_000_000)
		for(round in 0 until 100) {
			val seed = "seed ${first + round}"; val random = Random((first + round).toLong())
			val link = when(round % 4) { 0 -> link(24); 1 -> link(24, repair = 0); 2 -> link(13, data = 1, last = 9); else -> link(402, data = 1, repair = 1, last = 9) }
			val l = Layout(link, 1 + random.nextInt(3)); val whole = whole(l, random(link.length.toInt(), random))
			val places = (0 until l.lines).flatMap { line -> (0 until l.groupData + l.groupRepair).map { l.at(line, it) } }.filter { it >= 0 }
			// Lost: single articles, a gap, or both.
			val gaps = HashSet<Int>(); val kind = random.nextInt(3)
			fun some() = (places.size * random.nextDouble() * .12).toInt() + 1
			if(kind != 1) repeat(some()) { gaps.add(places[random.nextInt(places.size)]) }
			if(kind != 0) random.nextInt(places.size).let { from -> repeat(some()) { gaps.add(places[(from + it) % places.size]) } }

			// What a simple search finds: complete lines and columns until nothing changes.
			val open = gaps.groupByTo(TreeMap()) { l.line(it) }.mapValuesTo(TreeMap()) { it.value.toMutableSet() }
			do {
				val before = open.values.sumOf { it.size }
				open.values.removeIf { it.size <= l.groupRepair }
				for(some in open.values.flatten().groupBy { Pair(l.setOf(l.line(it)), l.column(it)) }.values) if(some.size <= l.rows) some.forEach { open.getValue(l.line(it)).remove(it) }
				open.values.removeIf { it.isEmpty() }
			} while(open.values.sumOf { it.size } < before)

			val groups = { line: Int -> line < l.groups }; val every = { _: Int -> true }; val chunks = { c: Int -> c < l.groupData }
			for((all, needed, usable) in listOf(Triple(true, every, every), Triple(true, groups, every), Triple(false, groups, every), Triple(false, groups, chunks))) {
				val plan = rescue(l, gaps, all, needed, { _, column -> usable(column) }); val left = plan.left.map(l::line).filter(needed).toSet()
				if(all) assertEquals(seed, open.keys.filter(needed).toSet(), left) else assertTrue(seed, left.containsAll(open.keys.filter(needed)))
				for(s in plan.steps) assertTrue(seed, if(s is Step.Along) all || needed(s.line) else usable((s as Step.Down).column))
				val level = gaps.associateWithTo(HashMap()) { Int.MAX_VALUE }; val there = HashMap<Int, ByteArray>()
				for(step in plan.steps.sortedBy { it.level }) {
					val found = step.all { n ->
						assertTrue("$seed: needs $n, which is not there yet", (level[n] ?: 0) < step.level)
						there[n] ?: whole[n]
					}
					step.lost.forEachIndexed { i, n ->
						assertArrayEquals("$seed: $n", whole[n], found[i])
						there[n] = found[i]
						level[n] = step.level
					}
				}
				for(n in gaps) if(needed(l.line(n))) assertTrue("$seed: $n", (n in there) != (n in plan.left))
			}
			if(open.isEmpty()) complete++ else partly++
		}
		assertTrue("$complete could be completed and $partly not", complete > 10 && partly > 10)
	}

	@Test fun rowsOfSomethingElseAreNoticed() {
		val layout = Layout(link(24), 2); val size = (23 * 4 + 1) * 1024 + 333; val whole = whole(layout, random(size), random(size))
		val lost = layout.at(7, 1)
		assertThrows(ForeignException::class.java) { Step.Down(layout, 0, 1, listOf(lost), 1).all { whole[it] } }
		// The groups know nothing of that.
		assertArrayEquals(whole[lost], Step.Along(layout, 7, listOf(lost), 1).all { whole[it] }[0])
	}

	@Test fun whatIsMostUrgentGoesFirst() {
		val l = Layout(link(803), 3) // three sets
		fun lose(line: Int, vararg columns: Int) = columns.map { l.at(line, it) }
		// Set 1: a group that needs an extra row. Set 0: two of them. Groups 5 and 8 can repair themselves.
		val gaps = lose(4, 0, 1, 2) + lose(3, 0, 1, 2) + lose(6, 0, 1, 2) + lose(5, 3) + lose(8, 2, 3)
		val steps = rescue(l, gaps).steps
		val all = choose(l, steps, Long.MAX_VALUE)
		assertEquals(Pair(steps, 0L), all)
		fun lines(limit: Long) = choose(l, steps, limit).run { Pair(first.flatMap { it.lost }.map(l::line).distinct().sorted(), second) }
		val cost = steps.sumOf { it.cost }; val down = 268 * 1024L; val along = 4 * 1024L
		assertEquals(2 * down + 5 * along, cost) // one column is enough for both groups of set 0
		assertEquals(Pair(listOf(3, 4, 5, 6, 8), 0L), lines(cost))
		assertEquals(Pair(listOf(3, 4, 6, 8), along), lines(cost - 1))
		assertEquals(Pair(listOf(4, 5, 8), cost - down - 3 * along), lines(down + 3 * along))
		assertEquals(Pair(listOf(8), cost - along), lines(along))
		assertEquals(Pair(listOf<Int>(), cost), lines(along - 1))
	}

	/** Review 6502566386 P2 */
	@Test fun onlyWhatIsMissingCanBeCalculated() {
		for((missing, using, wanted) in listOf(Triple(listOf(1), listOf(4), listOf(2)), Triple(listOf(1), listOf(4), listOf(1, 0)), Triple(listOf(), listOf(), listOf(3)), Triple(listOf(1, 2), listOf(4), listOf(1))))
			assertThrows(IllegalArgumentException::class.java) { Repair.mixer(4, missing, using, wanted, 8) }
		for((missing, using, wanted) in listOf(Triple(listOf(1), listOf(4), listOf(1, 5)), Triple(listOf(), listOf(), listOf(4)))) Repair.mixer(4, missing, using, wanted, 8)
	}

	@Test fun howManyRowsThereAreIsFoundOutByAsking() {
		val link = link(803, data = 1, last = 1024); val usual = Layout(link).usualRows; val random = Random(4)
		for(rows in listOf(0, usual, 5, 16)) {
			val l = Layout(link, rows); val most = Layout(link, MAX_ROWS)
			fun find(lost: (row: Int) -> Boolean = { false }) = findRows(link) { layout, numbers ->
				assertEquals(most.articles, layout.articles)
				numbers.filter { n -> layout.line(n).let { it >= l.lines || lost(it - l.groups) } }.toIntArray()
			}
			assertEquals(rows, find())
			if(rows == 0) continue
			// Also if a lot is lost, all in one piece or here and there.
			val half = (l.lines - l.groups) / 2
			for(from in listOf(0, half)) assertTrue(find { it in from until from + half } in usual..rows)
			assertTrue(List(200) { find { random.nextInt(5) == 0 } }.count { it != rows } <= 1)
		}
		// Such a file can be read, but not with so many more articles.
		val huge = Link(ByteArray(32), Int.MAX_VALUE * 1024L, 1024, 1, 0, "")
		assertEquals(listOf(Int.MAX_VALUE, 5368710, 400), Layout(huge).run { listOf(groups, sets, setSize) })
		assertEquals(0, Layout(huge).usualRows) // review 6502566386 P2
		assertEquals(0, findRows(huge) { _, _ -> throw AssertionError("nobody can count them") })
	}
}
