package io.github.trafgals.dmid.core

import io.github.trafgals.dmid.core.Transfer.Cure
import io.github.trafgals.dmid.core.Transfer.State
import io.github.trafgals.dmid.core.Transfer.Step
import java.io.File
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicInteger
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class TransfersTest {
	@Test(timeout = 30000) fun whatGoesUpComesBack() = withPhone { case ->
		val file = case.file("reef.mp4", 2_000_000); val copy = File(case.mock.dir, "copy.mp4")
		val list = case.begin(); val told = AtomicInteger()
		list.onchange = { told.incrementAndGet() }
		val up = list.wait(list.upload(file.path, "Low tide.mp4", file.length()), State.DONE)
		assertEquals("Low tide.mp4", up.link!!.name)
		assertEquals(listOf(1.0, null, null), listOf(up.share, up.problem, up.small))
		case.checkWith(up.link!!, file.readBytes())
		val down = list.wait(list.download(up.link!!, "copy.mp4", copy.path), State.DONE)
		assertArrayEquals(file.readBytes(), copy.readBytes())
		assertEquals(listOf(copy.path), case.saved)
		assertEquals(0L, down.lost)
		assertFalse(list.busy)
		until("it is told") { told.get() > 0 } // not for every change: a fast machine is done with all of it by then
		until("nothing else is left") { case.kept() == setOf("${up.id}/original") }
		list.close()

		// They are still there the next time.
		val later = case.begin()
		assertEquals(list.all.map { listOf(it.id, it.upload, it.name, it.size, it.place, it.link?.canonical(), it.state, it.share) },
			later.all.map { listOf(it.id, it.upload, it.name, it.size, it.place, it.link?.canonical(), it.state, it.share) })
		later.tidy(upload = true)
		assertEquals(listOf(down.id), later.all.map { it.id })
		later.remove(down.id)
		assertTrue(later.all.isEmpty())
		until("nothing is left") { case.kept().isEmpty() }
		later.close()
		assertTrue("what was saved stays", copy.exists() && file.exists())
	}

	@Test(timeout = 30000) fun oneOfEachAtATime() = withPhone { case ->
		val list = case.begin(open = false)
		val first = case.file("first", 900_000)
		list.open = true
		val link = list.wait(list.upload(first.path, "first", first.length()), State.DONE).link!!
		list.open = false
		case.mock.tell("latency" to 60)
		val ups = List(3) { i -> case.file("up$i", 1_600_000 + i).let { list.upload(it.path, it.name, it.length()) } }
		val downs = List(3) { list.download(link, "down$it", File(case.mock.dir, "down$it").path) }
		assertTrue(list.busy)
		var both = false; val order = ArrayList<Long>()
		list.open = true
		until("all are done") {
			val all = list.all; val working = all.filter { it.state == State.WORKING }
			assertTrue(working.count { it.upload } <= 1 && working.count { !it.upload } <= 1)
			if(working.size == 2) both = true
			for(t in working) if(t.id !in order) order.add(t.id)
			all.all { it.state == State.DONE }
		}
		assertTrue(both)
		assertEquals(ups, order.filter { it in ups })
		assertEquals(downs, order.filter { it in downs })
		list.close()
	}

	/** An upload that takes a few seconds, after its first articles have arrived. */
	private fun TestPhone.halfway(list: Transfers, size: Int = 6_000_000): Pair<Long, File> {
		mock.tell("latency" to 150)
		val file = file("long", size); val id = list.upload(file.path, "long", file.length())
		until("something is there") { mock.tell().getInt("stored") > 0 }
		return Pair(id, file)
	}

	@Test(timeout = 30000) fun onlyWorksWhileItMay() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		list.open = false
		val link = list.wait(id, State.WAITING).link!!
		assertNull(list[id].problem)
		val stored = case.mock.tell("latency" to 0).getInt("stored")
		Thread.sleep(300)
		assertEquals(stored, case.mock.tell().getInt("stored"))
		assertTrue(list.busy)
		list.open = true
		assertEquals(link.canonical(), list.wait(id, State.DONE).link!!.canonical())
		case.checkWith(link, file.readBytes())
		list.close()
	}

	@Test(timeout = 30000) fun goesOnAfterTheAppWasKilled() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		val link = list[id].link!!
		until("it is written down") { link.canonical() in File(case.folder, "transfers.json").readText().replace("\\/", "/") }
		// Nothing gets a chance to tidy up: this is what the storage looked like at that moment.
		val moment = File(case.mock.dir, "moment")
		case.folder.copyRecursively(moment)
		list.close()
		case.folder.deleteRecursively()
		assertTrue(moment.renameTo(case.folder))
		case.mock.tell("latency" to 0)
		val later = case.begin(open = false)
		assertEquals(State.WAITING, later[id].state)
		later.open = true
		assertEquals(link.canonical(), later.wait(id, State.DONE).link!!.canonical())
		case.checkWith(link, file.readBytes())
		later.close()
	}

	@Test(timeout = 30000) fun whatIsPausedStaysPaused() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		list.pause(id)
		assertEquals(State.PAUSED, list[id].state)
		assertFalse(list.busy)
		val link = list[id].link!!
		list.close()
		case.mock.tell("latency" to 0)
		val later = case.begin()
		later.wake(login = true)
		Thread.sleep(200)
		assertEquals(State.PAUSED, later[id].state)
		later.resume(id)
		later.pause(id)
		later.resume(id) // before the work has noticed
		later.wait(id, State.DONE)
		case.checkWith(link, file.readBytes())
		later.close()
	}

	@Test(timeout = 30000) fun removingLeavesNothingBehind() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 5_000_000)
		val link = list.wait(list.upload(file.path, "some", file.length()), State.DONE).link!!
		case.mock.tell("latency" to 150)
		val copy = File(case.mock.dir, "copy"); val down = list.download(link, "copy", copy.path); val (up) = case.halfway(list)
		until("a part of it is saved") { copy.length() > 0 }
		list.remove(down)
		list.remove(up)
		assertEquals(1, list.all.size)
		until("it is gone") { !copy.exists() && case.kept() == setOf("1/original") }
		// The same for one that is paused.
		val second = list.download(link, "copy", copy.path)
		until("a part of it is saved") { copy.length() > 0 }
		list.pause(second)
		list.remove(second)
		until("it is gone too") { !copy.exists() && case.kept() == setOf("1/original") }
		list.close()
		assertTrue(file.exists())
	}

	@Test(timeout = 30000) fun anOutagePasses() = withPhone(Times(retry = 5, visible = listOf(5, 10), outage = 4500)) { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		case.mock.tell("latency" to 0, "outage" to 5500)
		until("it says so") { list[id].run { state == State.WORKING && problem != null } }
		until("it takes a break") { list[id].state == State.WAITING }
		list[id].run {
			assertTrue("$problem", "127.0.0.1" in problem!!)
			assertNull(cure)
		}
		assertTrue(list.busy)
		assertNull(list.wait(id, State.DONE).problem)
		case.checkWith(list[id].link!!, file.readBytes())
		list.close()
	}

	@Test(timeout = 30000) fun doesNotWaitLongerThanNecessary() = withPhone(Times(retry = 5, visible = listOf(5, 10), outage = 100), again = 60000) { case ->
		val list = case.begin(); val (id) = case.halfway(list)
		case.mock.tell("latency" to 0, "outage" to 4500)
		val over = now() + 4500
		until("it takes a break") { list[id].state == State.WAITING }
		while(now() < over + 1000) Thread.sleep(20) // the server is back, but the list does not know
		assertEquals(State.WAITING, list[id].state)
		assertNotNull(list[id].problem)
		list.wake()
		list.wait(id, State.DONE)
		list.close()
	}

	@Test(timeout = 30000) fun problemsWithTheLoginAreForThePersonToSolve() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 1000)
		case.server = null
		val id = list.upload(file.path, "some", file.length())
		assertEquals(Cure.SETTINGS, list.wait(id, State.FAILED).cure)
		assertFalse(list.busy)
		for((server, readOnly) in listOf(case.mock.server(pass = "wrong") to false, case.mock.server() to true)) {
			case.server = server
			case.mock.tell("readOnly" to readOnly)
			case.line.renew()
			list.wake(login = true)
			assertEquals(Cure.SETTINGS, list.wait(id, State.FAILED).cure)
			assertNotNull(list[id].problem)
		}
		case.mock.tell("readOnly" to false)
		list.wake() // another network does not help
		assertEquals(State.FAILED, list[id].state)
		list.wake(login = true)
		assertNull(list.wait(id, State.DONE).problem)
		list.close()
	}

	@Test(timeout = 30000) fun newSettingsWhileItGoesOn() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		case.mock.tell("latency" to 0)
		case.line.renew()
		list.wait(id, State.DONE)
		case.checkWith(list[id].link!!, file.readBytes())
		assertEquals(listOf(NntpException.Kind.CLOSED), case.problems.map { (it as NntpException).kind })
		list.close()
	}

	@Test(timeout = 30000) fun aFileThatHasChangedBeginsAnew() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		list.open = false
		val link = list.wait(id, State.WAITING).link!!
		file.appendText("more")
		case.mock.tell("latency" to 0)
		list.open = true
		assertEquals(Cure.RESTART, list.wait(id, State.FAILED).cure)
		list.resume(id) // that alone does not help
		assertEquals(Cure.RESTART, list.wait(id, State.FAILED).cure)
		list.resume(id, restart = true)
		val new = list.wait(id, State.DONE).link!!
		assertNotEquals(link.id, new.id)
		case.checkWith(new, file.readBytes())
		list.close()
	}

	@Test(timeout = 30000) fun aFileThatIsSomewhereElseNow() = withPhone { case ->
		val list = case.begin(); val (id, file) = case.halfway(list)
		list.open = false
		val link = list.wait(id, State.WAITING).link!!
		val moved = File(case.mock.dir, "moved"); val time = file.lastModified()
		assertTrue(file.renameTo(moved) && moved.setLastModified(time))
		case.mock.tell("latency" to 0)
		list.open = true
		assertEquals(Cure.CHOOSE, list.wait(id, State.FAILED).cure)
		list.resume(id, place = moved.path)
		assertEquals(link.id, list.wait(id, State.DONE).link!!.id)
		case.checkWith(link, moved.readBytes())
		list.close()
	}

	/** Review 6487791504 P1: it was overwritten, or deleted together with the download. */
	@Test(timeout = 30000) fun anotherFileInThePlaceOfADownloadStays() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 5_000_000); val copy = File(case.mock.dir, "copy"); val other = case.random(4_000_000)
		val link = list.wait(list.upload(file.path, "some", file.length()), State.DONE).link!!
		for(more in listOf(false, true)) {
			case.mock.tell("latency" to 150)
			val id = list.download(link, "copy", copy.path)
			until("a part of it is saved") { copy.length() > 0 }
			list.open = false
			until("it waits") { list[id].state == State.WAITING }
			copy.writeBytes(other)
			case.mock.tell("latency" to 0)
			list.open = true
			assertEquals(Cure.CHOOSE, list.wait(id, State.FAILED).cure)
			assertArrayEquals(other, copy.readBytes())
			if(more) {
				val place = File(case.mock.dir, "another place")
				list.resume(id, place = place.path)
				list.wait(id, State.DONE)
				assertArrayEquals(file.readBytes(), place.readBytes())
			}
			list.remove(id)
			until("nothing else is left") { case.kept() == setOf("1/original") }
			assertArrayEquals(other, copy.readBytes())
			copy.delete()
		}
		list.close()
	}

	@Test(timeout = 30000) fun aFullPhone() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 900_000); val copy = File(case.mock.dir, "copy")
		val link = list.wait(list.upload(file.path, "some", file.length()), State.DONE).link!!
		case.full = true
		val id = list.download(link, "copy", copy.path)
		assertEquals(Cure.ROOM, list.wait(id, State.FAILED).cure)
		case.full = false
		list.resume(id)
		list.wait(id, State.DONE)
		assertArrayEquals(file.readBytes(), copy.readBytes())
		list.close()
	}

	@Test(timeout = 30000) fun saysWhatIsLost() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 900_000); val copy = File(case.mock.dir, "copy")
		val link = list.wait(list.upload(file.path, "some", file.length()), State.DONE).link!!
		case.mock.tell("loseOf" to listOf("d" to 1, "p" to 0, "p" to 1, "p" to 2, "p" to 3).map { (type, index) -> listOf(link.canonical(), type, index, 0) })
		assertEquals(900_000L - 768_000, list.wait(list.download(link, "copy", copy.path), State.DONE).lost)
		list.close()
	}

	@Test(timeout = 30000) fun smallVersionsCanBeWatchedBeforeTheOriginalIsThere() = withPhone { case ->
		case.made = { folder, _ -> case.small(folder) }
		case.hold = 5_000_000
		val list = case.begin(); val file = case.file("film.mkv", 12_000_000)
		val id = list.upload(file.path, "film.mkv", file.length(), listOf(480))
		assertEquals(Step.WAITING, list[id].small!!.step)
		until("it is ready") { list[id].small!!.step == Step.READY }
		assertEquals(listOf("480p"), list[id].small!!.names)
		assertEquals(State.WORKING, list[id].state)
		val found = Pool(case.mock.server()).use { VersionList.fetch(list[id].link!!, it) { true } }!!
		assertEquals(listOf("480p", "1080p"), found.all.map { it.label })
		assertEquals(2, found.stills!!.count)
		case.checkWith(found.versions[0].link, case.random(200_000))
		case.hold = Long.MAX_VALUE
		list.wait(id, State.DONE)
		case.checkWith(list[id].link!!, file.readBytes())
		until("nothing else is left") { case.kept() == setOf("$id/original") }
		assertEquals(1, case.shrunk.get())
		list.close()
	}

	@Test(timeout = 30000) fun whatThePhoneHasMadeIsNotMadeTwice() = withPhone { case ->
		case.made = { folder, _ -> case.small(folder) }
		case.mock.tell("latency" to 200)
		val file = case.file("film.mkv", 3_000_000); val list = case.begin(); val id = list.upload(file.path, "film.mkv", file.length(), listOf(480))
		until("it is on its way") { list[id].small!!.run { step == Step.SENDING && done > 0 } }
		list.close()
		case.mock.tell("latency" to 0)
		val later = case.begin(open = false)
		assertTrue("how far it was", later[id].small!!.run { step == Step.SENDING && done > 0 })
		later.open = true
		assertEquals(Step.READY, later.wait(id, State.DONE).small!!.step)
		assertEquals(1, case.shrunk.get())
		later.close()

		// Unless it was interrupted.
		case.made = { folder, wanted ->
			File(folder, "480.mp4").writeBytes(ByteArray(10))
			while(wanted()) Thread.sleep(5)
			throw CancellationException()
		}
		val second = case.begin(); val other = second.upload(file.path, "film.mkv", file.length(), listOf(480))
		until("it is being made") { second[other].small!!.step == Step.MAKING }
		second.close()
		case.made = { folder, _ ->
			assertTrue(folder.list()!!.isEmpty())
			case.small(folder)
		}
		val third = case.begin()
		assertEquals(Step.READY, third.wait(other, State.DONE).small!!.step)
		third.close()
	}

	/** Review 6488356338 P3: a phone ends apps without a word, and then the list has to say how far everything was. */
	@Test(timeout = 30000) fun aSuddenEndDoesNotSendItBackToNothing() = withPhone(Times(retry = 5, visible = listOf(5, 10), outage = 10000, keep = 100)) { case ->
		case.mock.tell("latency" to 50)
		case.hold = 8_000_000
		val list = case.begin(); val file = case.file("film.mkv", 9_000_000); val id = list.upload(file.path, "film.mkv", file.length())
		// Nothing but its progress changes on the way there.
		until("the list says how far it is") {
			val share = list[id].share
			share > .5 && JSONObject(File(case.folder, "transfers.json").readText()).getJSONArray("transfers").getJSONObject(0).getDouble("share") >= share
		}
		case.mock.tell("latency" to 0)
		case.hold = Long.MAX_VALUE
		list.wait(id, State.DONE)
		list.close()
	}

	@Test(timeout = 30000) fun withoutASmallVersionTheOriginalIsFine() = withPhone { case ->
		case.made = { _, _ -> throw IOException("This phone cannot do that") }
		val list = case.begin(); val file = case.file("film.mkv", 900_000)
		val id = list.upload(file.path, "film.mkv", file.length(), listOf(480))
		val done = list.wait(id, State.DONE)
		assertEquals(listOf(Step.FAILED, "This phone cannot do that"), done.small!!.run { listOf(step, problem) })
		case.checkWith(done.link!!, file.readBytes())
		until("nothing else is left") { case.kept() == setOf("$id/original") }

		// It can be tried again, which does not touch the original.
		val stored = case.mock.tell().getInt("stored")
		case.made = { folder, _ -> case.small(folder) }
		list.resume(id)
		until("it is there") { list[id].run { state == State.DONE && small!!.step == Step.READY } }
		assertEquals(done.link!!.id, list[id].link!!.id)
		assertNull(list[id].small!!.problem)
		// 480p in two articles, the stills in one, each with two for repair, and three copies of the list
		assertEquals(stored + 6 + 3 + 3, case.mock.tell().getInt("stored"))

		// Only still pictures: they can be all that somebody wants.
		case.made = { folder, _ -> case.small(folder).let { Made(it.width, it.height, it.duration, listOf(), it.stills) } }
		val pictures = list.wait(list.upload(file.path, "film.mkv", file.length(), stills = true), State.DONE)
		assertEquals(Step.READY, pictures.small!!.step)
		Pool(case.mock.server()).use { VersionList.fetch(pictures.link!!, it) { true } }!!.let { assertTrue(it.versions.isEmpty()); assertEquals(2, it.stills!!.count) }
		case.made = { _, _ -> null }
		assertEquals(Step.NEEDLESS, list.wait(list.upload(file.path, "film.mkv", file.length(), listOf(480)), State.DONE).small!!.step)
		// cubic review 5058286280: whoever says nothing of them gets them along with the smaller versions, and only then.
		assertEquals(List(4) { true }, case.pictured)
		assertNull(list.wait(list.upload(file.path, "film.mkv", file.length()), State.DONE).small)
		list.close()
	}

	@Test(timeout = 30000) fun leavesOutWhereItWasFilmed() = withPhone { case ->
		val file = File(case.mock.dir, "camera.mp4").apply { writeBytes(Camera.movie()) }; val read = File(case.mock.dir, "read"); val list = case.begin()
		for(clean in listOf(false, true)) {
			val done = list.wait(list.upload(file.path, "camera.mp4", file.length(), clean = clean), State.DONE)
			case.mock.tell("read" to mapOf("link" to done.link!!.canonical(), "to" to read.path))
			assertEquals(!clean, Camera.place in read.readText(Charsets.ISO_8859_1))
			assertEquals(done.size, read.length())
		}
		val other = case.file("other.mp4", 1000)
		assertNull(list.wait(list.upload(other.path, "other.mp4", other.length(), clean = true), State.FAILED).link)
		list.close()
	}

	@Test(timeout = 30000) fun moreRepairDataForThoseWhoWantIt() = withPhone { case ->
		val list = case.begin(); val file = case.file("some", 900_000)
		for(n in listOf(2, 16)) assertEquals(n, list.wait(list.upload(file.path, "some", file.length(), repair = n), State.DONE).link!!.groupRepair)
		assertEquals(2 + 2 + 2 + 16, case.mock.tell().getInt("stored"))
		list.close()
	}

	@Test(timeout = 30000) fun aDamagedListIsKept() = withPhone { case ->
		case.folder.mkdirs()
		File(case.folder, "transfers.json").writeText("{\"transfers\":[{\"id\":1,")
		val list = case.begin()
		assertTrue(list.all.isEmpty())
		val file = case.file("some", 1000)
		list.wait(list.upload(file.path, "some", file.length()), State.DONE)
		list.close()
		assertEquals(listOf("{\"transfers\":[{\"id\":1,"), case.folder.listFiles()!!.filter { it.name.endsWith(".damaged") }.map { it.readText() })
	}
}
