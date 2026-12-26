package io.github.trafgals.dmid.core

import io.github.trafgals.dmid.core.Transfer.Check.State.FINE
import io.github.trafgals.dmid.core.Transfer.Check.State.LOST
import io.github.trafgals.dmid.core.Transfer.Check.State.MISSING
import io.github.trafgals.dmid.core.Transfer.Check.State.NEW
import io.github.trafgals.dmid.core.Transfer.Check.State.UNSURE
import io.github.trafgals.dmid.core.Transfer.State
import java.io.File
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/** Uploads on the list are looked after: when, in which order, and what it says about them. For what is done, see [CareTest]. */
class LookingAfterTest {
	/** Two parts and four repair articles. */
	private val size = 1_000_000
	private fun TestPhone.uploaded(list: Transfers, name: String = "some", clean: Boolean = false, file: File = file(name, size)): Transfer =
		list.wait(list.upload(file.path, name, file.length(), clean = clean), State.DONE)
	private fun TestPhone.lose(t: Transfer, vararg names: String) = mock.tell("loseOf" to articles(t.link!!, *names))
	private fun Transfers.checkOf(id: Long) = this[id].check!!
	private fun Transfers.said(id: Long) = checkOf(id).run { listOf(state, at, missing, restored, problem, error, asked, going, phase, share) }
	/** Waits for the next check of an upload, which [begin] should lead to. */
	private fun Transfers.looked(id: Long, begin: () -> Unit): Transfer.Check {
		val before = checkOf(id).at
		begin()
		until("$id is checked", { said(id) }) { checkOf(id).run { at > before && !going } }
		return checkOf(id)
	}
	private fun Transfer.Check.says(state: Transfer.Check.State, missing: Int, restored: Int, lost: Long = 0, stranded: Boolean = false, problem: String? = null) {
		assertEquals(listOf(state, missing, restored, lost, stranded, null), listOf(this.state, this.missing, this.restored, this.lost, this.stranded, error))
		if(problem == null) assertNull(this.problem) else assertTrue("${this.problem}", problem in this.problem!!)
	}

	@Test(timeout = 30000) fun everyNowAndThen() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		assertEquals(listOf(NEW, 0L, false, false), list.checkOf(t.id).run { listOf(state, at, asked, going) })
		/** What a check on that day shows. Null if there is none. */
		fun on(day: Double): Transfer.Check? {
			case.later = day
			if(!list.due) return null
			return list.looked(t.id) { list.tending = true }.also { list.tending = false }
		}
		assertNull(on(.9))
		on(1.1)!!.says(FINE, 0, 0)
		case.lose(t, "d0", "p1")
		assertNull(on(15.0))
		on(15.2)!!.says(FINE, 2, 2)
		case.checkWith(t.link!!, case.random(size))
		// Where something was missing there may soon be more.
		assertNull(on(18.1))
		on(18.3)!!.says(FINE, 0, 0)
		assertNull(on(32.2))
		list.every = 7
		on(32.2)!!.says(FINE, 0, 0)
		list.every = 0
		assertNull(on(400.0))
		// Unless somebody asks. That does not need anything but what uploads need.
		case.lose(t, "d1")
		assertFalse(list.busy)
		list.looked(t.id) { list.check() }.says(FINE, 1, 1)
		assertFalse(list.busy)
		assertThrows(IllegalArgumentException::class.java) { list.every = -1 }
		assertEquals(0, list.every)
		list.close()
	}

	/** Review 6502566386 P2 */
	@Test(timeout = 30000) fun whatIsNotCertainIsLookedAtAgainSoon() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		case.mock.tell("refuseSome" to mapOf("line" to "503 try again later", "of" to articles(t.link!!, "d1")))
		list.looked(t.id) { list.check(t.id) }.says(UNSURE, 0, 0, problem = "503 try again later")
		case.mock.tell("refuseSome" to mapOf("line" to "", "of" to listOf<Any>()))
		case.later = 2.9
		assertFalse(list.due)
		case.later = 3.1
		assertTrue(list.due)
		list.looked(t.id) { list.tending = true }.says(FINE, 0, 0)
		case.later = 6.3
		assertFalse(list.due)
		list.close()
	}

	@Test(timeout = 30000) fun onlyWhileItMay() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		case.later = 2.0
		list.every = 14 // nobody has said that it may look by itself
		Thread.sleep(100)
		assertEquals(NEW, list.checkOf(t.id).state)
		list.open = false
		list.check(t.id)
		assertTrue(list.busy && list.checkOf(t.id).asked)
		Thread.sleep(100)
		assertEquals(NEW, list.checkOf(t.id).state)
		list.looked(t.id) { list.open = true }.says(FINE, 0, 0)
		// It ends as soon as it may not go on, and begins again when it may.
		case.mock.tell("latency" to 200)
		case.later = 20.0
		list.open = false
		list.tending = true
		until("it is going on") { list.checkOf(t.id).run { going && phase == Phase.CHECKING } }
		list.tending = false
		until("it has ended") { !list.checkOf(t.id).going }
		assertTrue(list.due)
		case.mock.tell("latency" to 0)
		list.looked(t.id) { list.tending = true }.says(FINE, 0, 0)
		list.close()
	}

	@Test(timeout = 30000) fun whatIsAskedForComesFirstAndUploadsComeBeforeAll() = withPhone { case ->
		val list = case.begin(); val all = List(3) { case.uploaded(list, "some$it") }.map { it.id }
		case.later = 2.0
		list.open = false
		list.check(all[2])
		list.tending = true // for what was asked for, too
		until("all are checked") { all.all { list.checkOf(it).state == FINE } }
		assertEquals(listOf(all[2], all[0], all[1]), all.sortedBy { list.checkOf(it).at })
		assertFalse(list.due || list.busy)

		case.mock.tell("latency" to 200)
		case.later = 20.0
		list.open = true
		list.tending = true
		until("one is going on") { all.any { list.checkOf(it).going } }
		val new = case.file("new", size); val id = list.upload(new.path, "new", new.length())
		until("the upload goes on") { list[id].state == State.WORKING }
		assertFalse(list.due || all.any { list.checkOf(it).going })
		case.mock.tell("latency" to 0)
		list.wait(id, State.DONE)
		until("all are checked again") { all.all { list.checkOf(it).at > case.clock() - 86_400_000 } }
		assertEquals(NEW, list.checkOf(id).state)
		list.close()
	}

	@Test(timeout = 30000) fun itCanBeStopped() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		case.later = 2.0
		case.mock.tell("latency" to 200)
		fun going() = until("it is going on") { list.checkOf(t.id).going }
		fun stopped() = until("it has ended") { !list.checkOf(t.id).run { going || asked } }
		for(stop in listOf({ list.pause(t.id) }, { list.pause() })) {
			list.check(t.id)
			going()
			stop()
			stopped()
			assertFalse(list.busy)
		}
		// One that nobody has asked for comes back another day, and does not end with what somebody has begun.
		assertTrue(list.due)
		list.tending = true
		going()
		list.pause()
		assertTrue(list.checkOf(t.id).going)
		list.pause(t.id)
		stopped()
		assertFalse(list.due)
		assertEquals(NEW, list.checkOf(t.id).state)
		case.mock.tell("latency" to 0)
		case.later = 3.1
		assertTrue(list.due)
		list.looked(t.id) { list.tending = true }
		list.close()
	}

	@Test(timeout = 30000) fun theOriginalHelpsWhenNothingElseDoes() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list); val file = File(t.place); val most = arrayOf("d0", "d1", "p0", "p1", "p2")
		case.lose(t, *most)
		list.looked(t.id) { list.check(t.id) }.says(FINE, 5, 5)
		// It is somewhere else now.
		val moved = File(case.mock.dir, "moved"); val time = file.lastModified()
		assertTrue(file.renameTo(moved) && moved.setLastModified(time))
		case.lose(t, *most)
		repeat(2) { list.looked(t.id) { list.check(t.id) }.says(LOST, 5, 0, size.toLong(), stranded = true) }
		case.file("other", size + 1).let { other -> list.looked(t.id) { list.check(t.id, other.path) }.says(LOST, 5, 0, size.toLong(), stranded = true) }
		list.looked(t.id) { list.check(t.id, moved.path) }.says(FINE, 5, 5)
		case.checkWith(t.link!!, moved.readBytes())
		list.close()
	}

	/** Somebody says where the file is now while a check is going on that has already looked for it. */
	@Test(timeout = 30000) fun theOriginalIsFoundDuringACheck() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list); val file = File(t.place); val moved = File(case.mock.dir, "moved"); val time = file.lastModified()
		assertTrue(file.renameTo(moved) && moved.setLastModified(time))
		case.lose(t, "d0", "d1", "p0", "p1", "p2")
		var looks = 0
		case.onopen = { place ->
			looks++
			if(place == t.place) list.check(t.id, moved.path)
		}
		list.check(t.id)
		until("the file is used", { list.said(t.id) }) { list.checkOf(t.id).run { state == FINE && !going && !asked } }
		list.checkOf(t.id).says(FINE, 5, 5)
		assertEquals(2, looks)
		case.checkWith(t.link!!, moved.readBytes())
		assertFalse(list.busy)
		list.close()
	}

	/** What was left out of a video must not come back with a repair. */
	@Test(timeout = 30000) fun theOriginalIsWhatWasUploaded() = withPhone { case ->
		val list = case.begin(); val film = File(case.mock.dir, "camera.mp4").apply { writeBytes(Camera.movie()) }
		val t = case.uploaded(list, "camera.mp4", clean = true, file = film)
		case.lose(t, "d0", "p0", "p1", "p2", "p3")
		list.looked(t.id) { list.check(t.id) }.says(FINE, 5, 5)
		val read = File(case.mock.dir, "read")
		case.mock.tell("read" to mapOf("link" to t.link!!.canonical(), "to" to read.path))
		assertEquals(t.size, read.length())
		assertFalse(Camera.place in read.readText(Charsets.ISO_8859_1))
		list.close()
	}

	@Test(timeout = 30000) fun aServerThatCannotBeReachedSaysNothing() = withPhone(Times(retry = 5, visible = listOf(5, 10), outage = 100), again = 60000) { case ->
		val list = case.begin(); val t = case.uploaded(list)
		val known = list.looked(t.id) { list.check(t.id) }.at
		// Whoever asked for it is still waiting.
		case.mock.tell("outage" to 4500) // what is shorter the pool gets over by itself
		val over = now() + 4500
		list.check(t.id)
		until("it says so", { list.said(t.id) }) { list.checkOf(t.id).run { error != null && !going } }
		list.checkOf(t.id).run { assertEquals(listOf(known, FINE, true), listOf(at, state, asked)) }
		assertTrue(list.checkOf(t.id).error!!, "127.0.0.1" in list.checkOf(t.id).error!!)
		assertTrue(list.busy)
		assertFalse(list.due)
		while(now() < over + 500) Thread.sleep(20)
		assertEquals(known, list.checkOf(t.id).at)
		list.looked(t.id) { list.wake() }.says(FINE, 0, 0)
		list.close()
	}

	@Test(timeout = 30000) fun withoutALoginItWaitsForADay() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		case.server = case.mock.server(pass = "wrong")
		case.line.renew()
		list.check(t.id)
		until("it says so", { list.said(t.id) }) { list.checkOf(t.id).run { error != null && !going } }
		assertFalse(list.busy || list.due)
		case.later = 1.1
		assertTrue(list.due)
		case.later = 0.0
		case.server = case.mock.server()
		case.line.renew()
		list.wake(login = true)
		assertTrue(list.due)
		list.looked(t.id) { list.tending = true }.says(FINE, 0, 0)
		// Whoever may not post can at least see how it is.
		case.lose(t, "d0")
		case.group = null
		list.looked(t.id) { list.check(t.id) }.says(MISSING, 1, 0, problem = "There is no newsgroup")
		case.group = "alt.binaries.test"
		case.mock.tell("readOnly" to true)
		list.looked(t.id) { list.check(t.id) }.says(MISSING, 1, 0, problem = "does not allow this account to post")
		case.mock.tell("readOnly" to false, "refuseSome" to mapOf("line" to "430 no such article", "of" to articles(t.link!!, "d1", "p0").filter { it[3] == 0 }))
		list.looked(t.id) { list.check(t.id) }.says(UNSURE, 3, 3)
		list.close()
	}

	/** Also if there are no checks otherwise, which could make up for it: review 6502566386 P2 */
	@Test(timeout = 30000) fun whoeverHasAskedGetsItWithTheRightLogin() = withPhone { case ->
		var list = case.begin().also { it.every = 0 }; val t = case.uploaded(list)
		fun login(pass: String? = null) {
			case.server = if(pass == null) case.mock.server() else case.mock.server(pass = pass)
			case.line.renew()
		}
		fun refused() {
			login("wrong")
			list.check(t.id)
			until("it says so", { list.said(t.id) }) { list.checkOf(t.id).run { error != null && !going } }
			assertFalse(list.busy || list.due)
		}
		refused()
		list.close()
		list = case.begin().also { it.every = 0 }
		list.wake() // another network is no other login
		assertFalse(list.busy || list.due)
		login()
		list.looked(t.id) { list.wake(login = true) }.says(FINE, 0, 0)
		// Unless nobody wants it any more.
		refused()
		list.pause(t.id)
		login()
		list.wake(login = true)
		assertFalse(list.busy || list.due)
		list.close()
	}

	@Test(timeout = 30000) fun whatIsKnownIsStillKnownTheNextTime() = withPhone { case ->
		val list = case.begin(); val t = case.uploaded(list)
		case.lose(t, "d0", "d1", "p0", "p1", "p2")
		assertTrue(File(t.place).renameTo(File(case.mock.dir, "moved")))
		list.looked(t.id) { list.check(t.id) }
		fun Transfers.all() = checkOf(t.id).run { listOf(state, at, missing, restored, lost, stranded, more, problem, error, asked, going) }
		val before = list.all()
		list.close()
		val later = case.begin()
		assertEquals(before, later.all())
		assertEquals(setOf("${t.id}/original"), case.kept())
		later.close()

		// One field less is no reason to lose the whole list (cubic review 6503378412 P1).
		val file = File(case.folder, "transfers.json"); val text = JSONObject(file.readText())
		text.getJSONArray("transfers").getJSONObject(0).getJSONObject("watch").remove("barred")
		file.writeText(text.toString())
		case.begin().run {
			assertEquals(before, all())
			close()
		}

		// Before version 2.1 uploads were not looked after, and nothing was kept.
		text.getJSONArray("transfers").getJSONObject(0).remove("watch")
		file.writeText(text.toString())
		File(case.folder, "${t.id}").deleteRecursively()
		val old = case.begin()
		assertTrue(old.due)
		assertTrue(File(case.mock.dir, "moved").renameTo(File(t.place)))
		old.looked(t.id) { old.tending = true }.says(LOST, 5, 0, size.toLong()) // nobody knows any more whether that is the file
		old.close()
	}

	@Test(timeout = 30000) fun whatIsTakenOffTheListIsForgotten() = withPhone { case ->
		val list = case.begin(); val all = List(2) { case.uploaded(list, "some$it") }
		case.mock.tell("latency" to 200)
		list.check(all[0].id)
		until("it is going on") { list.checkOf(all[0].id).going }
		list.remove(all[0].id)
		until("the rest of it has gone") { case.kept() == setOf("${all[1].id}/original") }
		list.tidy(upload = true)
		until("everything has gone") { case.kept().isEmpty() }
		case.later = 100.0
		assertFalse(list.due || list.busy)
		list.close()
	}

	/** A part of the work that is not a part of the transfer itself has its own progress. */
	@Test(timeout = 30000) fun repairDataAcrossTheWholeFile() = withPhone { case ->
		val list = case.begin(open = false).also { it.shape = Shape(4096, 8, 4) }; val file = case.file("some", 4096 * 8 * 150); val seen = ArrayList<Transfer>()
		list.onchange = { synchronized(seen) { seen.addAll(list.all) } }
		fun check(upload: Boolean, between: Phase) {
			val all = synchronized(seen) { seen.filter { it.upload == upload && it.state == State.WORKING && it.phase != null } }
			assertTrue(all.all { (it.part != null) == (it.phase == Phase.PREPARING || it.phase == Phase.RESCUING) })
			assertEquals(all.map { it.share }.sorted(), all.map { it.share })
			assertTrue("$between", all.any { it.phase == between && it.part!! in 0.0..1.0 })
		}
		val up = list.upload(file.path, "some", file.length())
		list.open = true
		val link = list.wait(up, State.DONE).link!!
		assertEquals(2, Layout(link).usualRows)
		assertNotNull(list.checkOf(up))
		case.mock.tell("loseOf" to articles(link, *(8..15).map { "d$it" }.toTypedArray(), "p4", "p5", "p6", "p7"))
		case.mock.tell("latency" to 5)
		val copy = File(case.mock.dir, "copy"); val down = list.download(link, "copy", copy.path)
		list.wait(down, State.DONE)
		assertArrayEquals(file.readBytes(), copy.readBytes())
		check(false, Phase.RESCUING)
		assertNull(list[down].check)
		case.mock.tell("latency" to 0)
		list.looked(up) { list.check(up) }.says(FINE, 12, 12)
		list.close()
	}
}
