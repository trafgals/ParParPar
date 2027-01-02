package io.github.trafgals.dmid

import android.content.ClipboardManager
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.text.Editable
import android.text.TextWatcher
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ProgressBar
import android.widget.RadioGroup
import android.widget.Switch
import android.widget.TextView
import androidx.core.content.IntentCompat
import androidx.core.graphics.Insets
import androidx.core.net.toUri
import androidx.core.view.ViewCompat
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.AnyLink
import io.github.trafgals.dmid.core.Entry
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.SyncLink
import io.github.trafgals.dmid.core.Transfer
import java.io.IOException
import java.util.Locale
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/** Three pages: what to watch, uploads, and downloads. Links and files also come in from other apps. */
class HomeActivity : Screen() {
	/** One of them. [typed] is what stands in its field. */
	private class Page(val list: RecyclerView, val items: Items) {
		var typed = ""
		var error: String? = null
	}
	/** What stands above the list. Null for what is not there. */
	private data class Head(val title: String, val intro: Boolean = false, val text: String? = null, val notice: Pair<String, String>? = null,
		/** Of the field for links, and what its button does. */
		val hint: String? = null, val action: String = "", val choose: Boolean = false, val error: String? = null, val under: String? = null,
		val nothing: String? = null)

	private lateinit var tabs: RadioGroup
	private lateinit var bar: View
	private lateinit var watch: Page
	private lateinit var uploads: Page
	private lateinit var downloads: Page
	private var room = Insets.NONE
	/** Files to upload, as soon as it is known where to. */
	private var waiting = listOf<Uri>()
	/** The upload whose file is chosen again, to go on with it or to repair it. */
	private var again = 0L

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		setContentView(R.layout.main)
		tabs = findViewById(R.id.tabs)
		bar = findViewById(R.id.bar)
		fun page(id: Int) = findViewById<RecyclerView>(id).let { Page(it, Items(it)) }
		watch = page(R.id.watch)
		uploads = page(R.id.uploads)
		downloads = page(R.id.downloads)
		again = state?.getLong("again") ?: 0
		waiting = state?.getStringArray("waiting").orEmpty().map { it.toUri() }
		tabs.setOnCheckedChangeListener { _, _ -> show() }
		if(state == null) tabs.check(R.id.tab_watch)
		edgeToEdge { room, keyboard ->
			this.room = room
			bar.isVisible = !keyboard
			arrange()
		}
		if(state == null) handle(intent)
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putLong("again", again)
		state.putStringArray("waiting", waiting.map { it.toString() }.toTypedArray())
	}
	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		arrange()
	}

	private fun arrange() {
		val wide = resources.configuration.screenWidthDp; val width = resources.displayMetrics.widthPixels
		bar.updateLayoutParams<FrameLayout.LayoutParams> {
			this.width = min(width - room.left - room.right - dp(24), dp(440))
			bottomMargin = room.bottom + dp(10)
		}
		findViewById<Stage>(R.id.stage).fade(room.top + dp(6), room.bottom + dp(if(bar.isVisible) 40 else 10))
		for(p in listOf(watch, uploads, downloads)) {
			// Lines that are too long are hard to read.
			val side = max(dp(10), (width - dp(if(p === watch) 1080 else 920)) / 2)
			p.list.setPadding(max(room.left + dp(10), side), room.top + dp(6), max(room.right + dp(10), side), room.bottom + dp(if(bar.isVisible) 90 else 16))
			p.items.columns = if(p === watch) max(2, min(wide, 1080) / 200) else max(1, min(wide, 920) / 440)
		}
	}

	override fun onNewIntent(intent: Intent) {
		super.onNewIntent(intent)
		setIntent(intent)
		closeSheet()
		handle(intent)
	}
	private fun handle(intent: Intent) {
		if(intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY != 0) return // that was dealt with then
		if(intent.hasExtra(TAB)) return tabs.check(intent.getIntExtra(TAB, R.id.tab_watch))
		when(intent.action) {
			Intent.ACTION_VIEW -> intent.dataString?.let(::watch)
			Intent.ACTION_SEND -> IntentCompat.getParcelableExtra(intent, Intent.EXTRA_STREAM, Uri::class.java)?.let { offer(listOf(it)) } ?: intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.let { watch(it.toString()) }
			Intent.ACTION_SEND_MULTIPLE -> offer(IntentCompat.getParcelableArrayListExtra(intent, Intent.EXTRA_STREAM, Uri::class.java).orEmpty())
		}
	}

	override fun onStart() {
		super.onStart()
		// Whoever came back from the settings has now entered what was missing.
		if(waiting.isNotEmpty() && ready()) offer(waiting)
	}
	private fun ready() = store.server != null && store.posting != null

	// --- What is on show ---

	private fun show() {
		val now = page()
		for(p in listOf(watch, uploads, downloads)) p.list.isVisible = p === now
		onBack(if(now === watch) null else ({ tabs.check(R.id.tab_watch) }))
		tabs.hideKeyboard()
		changed()
	}
	private fun page() = when(tabs.checkedRadioButtonId) {
		R.id.tab_uploads -> uploads
		R.id.tab_downloads -> downloads
		else -> watch
	}

	override fun changed() {
		val all = app.transfers.all
		for((id, name, upload) in listOf(Triple(R.id.tab_uploads, R.string.uploads, true), Triple(R.id.tab_downloads, R.string.downloads, false))) {
			val busy = all.firstOrNull { it.upload == upload && it.state == Transfer.State.WORKING }
			findViewById<TextView>(id).fill(if(busy == null) getString(name) else getString(R.string.tab_busy, getString(name), (busy.share * 100).toInt()))
		}
		when(val now = page()) {
			watch -> now.items.all = opened()
			uploads -> now.items.all = transfers(now, all.filter { it.upload }, Head(getString(R.string.uploads), text = getString(R.string.uploads_text), choose = ready(), nothing = getString(R.string.uploads_empty)))
			else -> now.items.all = transfers(now, all.filter { !it.upload }, Head(getString(R.string.downloads), hint = getString(R.string.download_hint).takeIf { store.server != null }, action = getString(R.string.download),
				under = if(Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || store.ask) getString(R.string.downloads_ask) else getString(R.string.downloads_to, getString(R.string.app_name)), nothing = getString(R.string.downloads_empty)))
		}
	}

	private fun opened(): List<Item> {
		val (libraries, files) = app.keeper.diary.list().partition { it.link is LibraryLink }
		val begun = files.filter { !it.done || it.sent > 0 }.take(12); val some = libraries.take(60); val shown = (begun + some).map { it.link!!.id }.toSet()
		val recent = store.recent.filter { it.id !in shown }
		val news = app.news.found?.let { Pair(getString(R.string.news_there, it.version), getString(R.string.news_show)) }
		fun section(name: Int, cards: List<Item>) = if(cards.isEmpty()) listOf() else listOf(Item(R.layout.section, name, null, true) { view ->
			(view as TextView).setText(name)
			ViewCompat.setAccessibilityHeading(view, true)
		}) + cards
		return listOf(head(watch, Head(getString(R.string.app_name), intro = shown.isEmpty() && recent.isEmpty(), hint = getString(R.string.link_hint), action = getString(R.string.open), error = watch.error, notice = news))) +
			section(R.string.going_on, begun.map { e -> card(e.link!!, e.title, texts.left(e), e) }) +
			section(R.string.libraries, some.map { e -> card(e.link!!, e.title, getString(if(e.sent > 0) R.string.tv_sent_library else R.string.library), e) }) +
			section(R.string.recent, recent.map { card(it, store.title(it), if(it is Link) texts.size(it.length) else getString(R.string.library), null) })
	}
	/** [entry]: what is known of it on all of the user's devices. */
	private fun card(link: AnyLink, name: String, about: String, entry: Entry?): Item {
		val title = name.ifEmpty { getString(if(link is Link) R.string.untitled else R.string.library) }; val picture = Posters.name(link)
		val length = (link as? Link)?.let { file -> store.duration(file).takeIf { it > 0 } ?: ((entry?.duration ?: 0) * 1000) } ?: 0
		val go = { open(link, name, from = app.libraryOf(entry?.from ?: app.keeper.diary.get(link.short)?.from)) }
		return Item(R.layout.card, link.id, listOf(title, about, length, (link as? Link)?.let(app::share), app.posters.age(picture)), false) { view ->
			fillCard(view, link, title, about, texts.time(length), { menu(link, title, go) }, open = go)
			if(!app.posters.show(view.findViewById(R.id.cover), picture) && entry != null) app.posters.fetch(entry) { changed() }
		}
	}

	private fun menu(link: AnyLink, title: String, go: () -> Unit) {
		val menu = sheet(title).row(getString(R.string.open), R.drawable.ic_play, action = go)
		app.libraryOf(app.keeper.diary.get(link.short)?.from)?.let { from -> menu.row(getString(R.string.open_library), R.drawable.ic_library) { open(from, from.name) } }
		menu.row(getString(R.string.share), R.drawable.ic_share) { share(link) }
			.row(getString(R.string.copy), R.drawable.ic_copy) { copy(link) }
		menu.tv(Opened(link, title))
		if(link is Link) menu.row(downloadText(link), R.drawable.ic_down) { downloadOrShow(link, title) }
		menu.row(getString(R.string.remove), R.drawable.ic_close) { app.forget(link) }.show()
	}

	/** Those that are not finished come first, in their order, then what has lost something, and then the others, the latest first. */
	private fun transfers(page: Page, all: List<Transfer>, head: Head): List<Item> {
		val (over, open) = all.partition { it.state == Transfer.State.DONE }
		val notice = when {
			store.server == null -> Pair(getString(R.string.first_server_text), getString(R.string.enter))
			page === uploads && store.posting == null -> Pair(getString(R.string.first_group), getString(R.string.enter))
			all.any { it.busy } && !app.allowed -> Pair(texts.waiting(), if(app.online) getString(R.string.use_mobile) else "")
			else -> null
		}
		val care = if(page === uploads) store.every else null; val idle = over.any { !it.busy }
		val tidy = Item(R.layout.tidy, "tidy", listOf(care, idle), true) { view ->
			view.findViewById<TextView>(R.id.care).fill(care?.let { getString(mapOf(7 to R.string.cared_7, 14 to R.string.cared_14, 30 to R.string.cared_30)[it] ?: R.string.cared_never) })
			view.findViewById<View>(R.id.check_all).run {
				isVisible = care != null && idle
				setOnClickListener { app.transfers.check() }
			}
			view.findViewById<View>(R.id.tidy).setOnClickListener { if(care == null) app.transfers.tidy(false) else forget(app.transfers.all.filter { it.check != null }) { app.transfers.tidy(true) } }
		}
		return listOf(head(page, head.copy(notice = notice, error = page.error, nothing = head.nothing.takeIf { all.isEmpty() }))) + open.map(::row) + over.reversed().sortedBy { !it.damaged }.map(::row) + if(over.isEmpty()) listOf() else listOf(tidy)
	}

	/** What is off the list is not looked after any more, so that takes a question. */
	private fun forget(all: List<Transfer>, work: () -> Unit) {
		if(all.isEmpty()) return
		val one = all.size == 1
		sheet(if(one) getString(R.string.forget_title, all[0].name) else resources.getQuantityString(R.plurals.forget_titles, all.size, all.size), getString(if(one) R.string.forget_text else R.string.forget_texts))
			.button(getString(R.string.cancel)).button(getString(R.string.remove), true, work).show()
	}

	private fun head(page: Page, head: Head) = Item(R.layout.head, "head", head, true) { view ->
		fun <T : View> part(id: Int): T = view.findViewById(id)
		part<View>(R.id.mark).isVisible = !head.intro
		part<TextView>(R.id.title).text = if(head.intro) "" else head.title
		part<View>(R.id.settings).setOnClickListener { settings() }
		part<View>(R.id.intro).isVisible = head.intro
		part<TextView>(R.id.text).fill(head.text)
		part<TextView>(R.id.error).fill(head.error)
		part<TextView>(R.id.under).fill(head.under)
		part<TextView>(R.id.nothing).fill(head.nothing)
		part<View>(R.id.notice).isVisible = head.notice != null
		part<TextView>(R.id.notice_text).fill(head.notice?.first)
		part<Button>(R.id.notice_button).run {
			fill(head.notice?.second)
			setOnClickListener {
				if(page === watch) return@setOnClickListener settings(news = true)
				if(store.server == null || (page === uploads && store.posting == null)) return@setOnClickListener settings(group = store.server != null)
				store.mobile = true
				app.changed()
			}
		}
		part<Button>(R.id.choose).run {
			isVisible = head.choose
			setOnClickListener { pick(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true), FILES) }
		}
		part<View>(R.id.field).isVisible = head.hint != null
		val go = part<Button>(R.id.go); val field = part<EditText>(R.id.link)
		fun label() { go.text = if(field.text.isBlank()) getString(R.string.paste) else head.action }
		field.hint = head.hint
		(field.tag as TextWatcher?)?.let(field::removeTextChangedListener)
		if(field.text.toString() != page.typed) field.setText(page.typed)
		val watcher = object : TextWatcher {
			override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {}
			override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {}
			override fun afterTextChanged(s: Editable) {
				page.typed = s.toString()
				label()
			}
		}
		field.tag = watcher
		field.addTextChangedListener(watcher)
		label()
		field.onEnter { enter(page, page.typed) }
		go.setOnClickListener {
			val text = page.typed.ifBlank { getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this)?.toString().orEmpty() }
			if(text.isBlank()) refuse(page, "", getString(R.string.clipboard_empty)) else enter(page, text)
		}
	}

	private fun refuse(page: Page, text: String, error: String?) {
		page.typed = text
		page.error = error
		// The field is not told by what is on the list, which only knows about the rest.
		page.list.findViewById<EditText>(R.id.link)?.run { if(this.text.toString() != text) setText(text) }
		changed()
	}
	private fun enter(page: Page, text: String) {
		(Link.find(text) ?: text).takeIf(SyncLink::isOne)?.let { own ->
			refuse(page, "", null)
			return join(own)
		}
		val link = try { find(text) } catch(e: LinkException) { return refuse(page, text, e.message) }
		if(page === downloads && link !is Link) return refuse(page, text, getString(R.string.download_library))
		refuse(page, "", null)
		if(page === downloads) download(link as Link, link.name) else open(link)
	}
	private fun watch(text: String) {
		tabs.check(R.id.tab_watch)
		enter(watch, text)
	}

	// --- Uploads and downloads on the list ---

	private fun row(t: Transfer): Item {
		val about = texts.about(t); val more = texts.more(t); val bad = t.problem != null && t.state != Transfer.State.PAUSED; val check = t.check
		val goes = t.state != Transfer.State.DONE || check?.going == true; val damaged = t.damaged && !goes
		val done = ((if(check?.going == true) check.share else t.part ?: t.share) * 1000).roundToInt(); val pictures = listOfNotNull(Posters.name(t.place), t.link?.let { Posters.name(it) })
		val picture = pictures.firstOrNull(app.posters::has) ?: pictures[0]
		val first = way(t); val second = if(!t.upload || t.link == null) null else if(t.state == Transfer.State.DONE && !t.stranded) watchIt(t) else copyIt(t)
		return Item(R.layout.transfer, t.id, listOf(t.name, about, more, bad, damaged, goes, done, t.state, check?.asked, first?.first, second?.first, app.posters.age(picture)), false) { view ->
			view.findViewById<TextView>(R.id.name).text = t.name
			view.findViewById<TextView>(R.id.state).run {
				fill(about)
				setTextColor(getColor(if(bad) R.color.bad else R.color.quiet))
			}
			view.findViewById<TextView>(R.id.small).run {
				fill(more)
				setTextColor(getColor(if(damaged) R.color.bad else R.color.quiet))
			}
			view.findViewById<TextView>(R.id.ending).text = t.name.substringAfterLast('.', "").take(5).uppercase(Locale.ROOT)
			if(!app.posters.show(view.findViewById(R.id.cover), picture) && (t.upload || t.state == Transfer.State.DONE)) app.posters.make(picture, t.place, Files.typeOf(t.name)) { changed() }
			view.findViewById<ProgressBar>(R.id.meter).run {
				isVisible = goes
				progress = done
			}
			for((id, what) in listOf(Pair(R.id.first, first), Pair(R.id.second, second))) view.findViewById<Button>(id).run {
				fill(what?.first)
				setOnClickListener { what?.second?.invoke() }
			}
			view.findViewById<ViewGroup>(R.id.buttons).isVisible = first != null || second != null
			view.findViewById<ImageButton>(R.id.more).run {
				contentDescription = getString(R.string.about, t.name)
				setOnClickListener { menu(t) }
			}
		}
	}
	/** What there is to do next. */
	private fun way(t: Transfer): Pair<String, () -> Unit>? {
		val transfers = app.transfers
		return when {
			t.stranded -> Pair(getString(R.string.choose_original)) { chooseAgain(t) }
			t.state == Transfer.State.DONE -> if(t.upload) copyIt(t) else Pair(getString(R.string.open)) { openFile(t) }
			t.cure == Transfer.Cure.SETTINGS -> Pair(getString(R.string.change_server)) { settings() }
			t.cure == Transfer.Cure.RESTART -> Pair(getString(R.string.restart)) { transfers.resume(t.id, restart = true) }
			t.cure == Transfer.Cure.CHOOSE && t.upload -> Pair(getString(R.string.choose_again)) { chooseAgain(t) }
			t.state == Transfer.State.FAILED -> Pair(getString(R.string.try_again)) { transfers.resume(t.id) }
			t.state == Transfer.State.PAUSED -> Pair(getString(R.string.proceed)) { transfers.resume(t.id) }
			t.problem != null && t.state == Transfer.State.WAITING -> Pair(getString(R.string.try_now)) { transfers.resume(t.id) }
			else -> Pair(getString(R.string.pause)) { transfers.pause(t.id) }
		}
	}
	private fun chooseAgain(t: Transfer) {
		again = t.id
		pick(Intent(Intent.ACTION_OPEN_DOCUMENT).setType("*/*"), AGAIN)
	}
	private fun copyIt(t: Transfer): Pair<String, () -> Unit>? = t.link?.takeIf { !it.shared }?.let { link -> Pair(getString(R.string.copy)) { copy(link) } }
	private fun watchIt(t: Transfer): Pair<String, () -> Unit>? = t.link?.takeIf { Files.typeOf(t.name).let { it.startsWith("video/") || it.startsWith("audio/") } }?.let { link -> Pair(getString(R.string.watch)) { open(link) } }

	private fun menu(t: Transfer) {
		val menu = sheet(t.name, texts.about(t)); val link = t.link; val transfers = app.transfers
		if(link != null) {
			val there = !t.upload || t.state == Transfer.State.DONE || t.small?.step == Transfer.Step.READY
			watchIt(t)?.takeIf { there }?.let { (name, watch) -> menu.row(name, R.drawable.ic_play, action = watch) }
			if(!link.shared) menu.row(getString(R.string.share), R.drawable.ic_share) { share(link) }.row(getString(R.string.copy), R.drawable.ic_copy) { copy(link) }
			if(there) menu.tv(Opened(link, t.name))
		}
		if(t.active) menu.row(getString(R.string.pause), R.drawable.ic_pause) { transfers.pause(t.id) }
		else if(t.state != Transfer.State.DONE || t.stranded) way(t)?.let { (name, go) -> menu.row(name, R.drawable.ic_again, action = go) }
		if(t.check != null) {
			if(t.busy) menu.row(getString(R.string.check_stop), R.drawable.ic_pause) { transfers.pause(t.id) }
			else menu.row(getString(R.string.check_now), R.drawable.ic_mended) { transfers.check(t.id) }
		}
		if(t.state == Transfer.State.DONE) menu.row(getString(R.string.tidy_one), R.drawable.ic_close) { if(t.upload) forget(listOf(t)) { transfers.remove(t.id) } else transfers.remove(t.id) }
		else menu.row(getString(R.string.cancel_it), R.drawable.ic_close) {
			if(t.share == 0.0) return@row transfers.remove(t.id)
			sheet(getString(R.string.cancel_title, t.name), getString(if(t.upload) R.string.cancel_upload else R.string.cancel_download))
				.button(getString(R.string.keep_on)).button(getString(R.string.cancel_it), true) { transfers.remove(t.id) }.show()
		}
		menu.show()
	}

	// --- New uploads ---

	@Deprecated("Deprecated in Java")
	override fun onActivityResult(code: Int, result: Int, data: Intent?) {
		@Suppress("DEPRECATION")
		super.onActivityResult(code, result, data)
		if(result != RESULT_OK || data == null) return
		if(code == FILES) offer(data.clipData?.let { all -> List(all.itemCount) { all.getItemAt(it).uri } } ?: listOfNotNull(data.data))
		if(code == AGAIN) data.data?.let { uri ->
			val id = again
			app.work.execute {
				val (place, problem) = try { Pair(app.files.look(uri).place, null) } catch(e: IOException) { Pair(null, e.message) }
				if(place == null) runOnUiThread { say(problem.orEmpty()) }
				else if(app.transfers.all.any { it.id == id && it.check != null }) app.transfers.check(id, place) else app.transfers.resume(id, place = place)
			}
		}
	}

	/** Looks at files and asks what to do with them. */
	private fun offer(uris: List<Uri>) {
		if(uris.isEmpty()) return
		tabs.check(R.id.tab_uploads)
		if(!ready()) {
			waiting = uris
			val server = store.server == null
			sheet(getString(if(server) R.string.first_server else R.string.uploads), getString(if(server) R.string.first_server_text else R.string.first_group))
				.button(getString(R.string.cancel)) { waiting = listOf() }.button(getString(R.string.enter), true) { settings(group = !server) }.show()
			return
		}
		waiting = listOf()
		app.work.execute {
			val found = ArrayList<Files.Found>(); val problems = ArrayList<String>()
			for(uri in uris.distinct()) try { found.add(app.files.look(uri)) } catch(e: IOException) { problems.add(e.message.orEmpty()) }
			runOnUiThread { if(!isFinishing && !isDestroyed) ask(found, problems) }
		}
	}

	private fun ask(files: List<Files.Found>, problems: List<String>) {
		val trouble = problems.distinct().joinToString("\n")
		if(files.isEmpty()) return sheet(getString(R.string.cannot_upload), trouble).button(getString(R.string.close)).show()
		val size = texts.size(files.sumOf { it.size }); val films = files.any { it.video }; val located = files.any { it.located }
		lateinit var options: View
		fun chip(id: Int): CheckBox = options.findViewById(id)
		val sizes = mapOf(240 to R.id.size_240, 360 to R.id.size_360, 480 to R.id.size_480, 720 to R.id.size_720, 1080 to R.id.size_1080)
		val protection = mapOf(2 to R.id.protection_2, 4 to R.id.protection_4, 8 to R.id.protection_8, 16 to R.id.protection_16)
		var sent = false
		val sheet = sheet(if(files.size == 1) files[0].name else resources.getQuantityString(R.plurals.chosen, files.size, files.size, size), if(files.size == 1) size else files.joinToString("\n", limit = 8) { it.name })
		sheet.with(R.layout.upload) { view ->
			options = view
			view.findViewById<TextView>(R.id.unusable).fill(trouble)
			for(id in listOf(R.id.smalls, R.id.smalls_text, R.id.sizes)) view.findViewById<View>(id).isVisible = films
			sizes.forEach { (n, id) -> chip(id).isChecked = n in store.sizes }
			chip(R.id.stills).isChecked = store.stills
			view.findViewById<View>(R.id.located).isVisible = located
			view.findViewById<Switch>(R.id.clean).isChecked = true
			val group = view.findViewById<RadioGroup>(R.id.protection); val amount = view.findViewById<TextView>(R.id.amount)
			group.setOnCheckedChangeListener { _, id -> amount.text = getString(R.string.protection_text, protection.entries.first { it.value == id }.key.let { (it * 100 / 64.0 + 1).roundToInt() }) } // and 1 % across all of it
			group.check(protection[store.repair] ?: R.id.protection_4)
		}
		sheet.button(getString(R.string.cancel)).button(getString(R.string.upload), true) {
			sent = true
			if(films) {
				store.sizes = sizes.filterValues { chip(it).isChecked }.keys.toList()
				store.stills = chip(R.id.stills).isChecked
			}
			store.repair = options.findViewById<RadioGroup>(R.id.protection).checkedRadioButtonId.let { id -> protection.entries.first { it.value == id }.key }
			val clean = options.findViewById<Switch>(R.id.clean).isChecked
			for(f in files) {
				app.transfers.upload(f.place, f.name, f.size, if(f.video) store.sizes else listOf(), f.video && store.stills, f.located && clean, store.repair)
				// Right now, because when it is uploaded, the file may not be read any more.
				app.posters.make(Posters.name(f.place), f.place, f.type) { changed() }
			}
			askForNotes()
		}
		sheet.setOnDismissListener { if(!sent) files.forEach { app.host.release(it.place) } }
		sheet.show()
	}

	companion object {
		const val TAB = "tab"
		private const val FILES = 2
		private const val AGAIN = 3
	}
}
