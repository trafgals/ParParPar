package io.github.trafgals.dmid

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.os.Build
import android.os.Bundle
import android.os.PersistableBundle
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedCallback
import android.window.OnBackInvokedDispatcher
import androidx.core.graphics.Insets
import androidx.core.net.toUri
import androidx.core.view.isInvisible
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import io.github.trafgals.dmid.core.AnyLink
import io.github.trafgals.dmid.core.Folders
import io.github.trafgals.dmid.core.GoneException
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.Names
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.SyncLink
import io.github.trafgals.dmid.core.Transfer
import java.io.IOException
import java.text.NumberFormat
import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.math.roundToInt

/** What all screens do alike. */
abstract class Screen : Activity() {
	val app get() = application as App
	val store get() = app.store
	val texts by lazy { Texts(this) }
	private var sheet: Sheet? = null
	private val watcher = { changed() }
	private var saving: Pair<Link, String>? = null // the download that a place is chosen for
	private var wanted: Pair<Link, String>? = null // the one that has to wait until the server is known

	/** The transfers or the network have changed. Called at every start too, and only while the screen can be seen. */
	protected open fun changed() {}

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		fun kept(key: String) = state?.getStringArray(key)?.let { (link, name) -> Pair(Link.recall(link) as Link, name) }
		saving = kept("saving")
		wanted = kept("wanted")
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		for((key, value) in mapOf("saving" to saving, "wanted" to wanted)) value?.let { (link, name) -> state.putStringArray(key, arrayOf(link.canonical(), name)) }
	}
	override fun onStart() {
		super.onStart()
		app.watchers.add(watcher)
		changed()
		// Whoever came back from the settings has now entered what was missing, or does not want to.
		val (link, title) = wanted ?: return
		wanted = null
		if(store.server != null) download(link, title)
	}
	override fun onStop() {
		super.onStop()
		app.watchers.remove(watcher)
	}
	override fun onDestroy() {
		super.onDestroy()
		closeSheet()
	}

	/** Until it is called again, going back does [work] instead of leaving the screen. */
	protected fun onBack(work: (() -> Unit)?) {
		if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
			(backwards as OnBackInvokedCallback?)?.let(onBackInvokedDispatcher::unregisterOnBackInvokedCallback)
			backwards = work?.let { OnBackInvokedCallback { it() } }?.also { onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, it) }
		} else backwards = work
	}
	private var backwards: Any? = null

	@SuppressLint("GestureBackNavigation") // newer phones do not call this
	@Suppress("UNCHECKED_CAST")
	@Deprecated("Deprecated in Java")
	override fun onBackPressed() {
		val work = backwards as? () -> Unit
		@Suppress("DEPRECATION")
		if(work != null) work() else super.onBackPressed()
	}

	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		sheet?.fit()
	}

	/** A sheet of glass to fill. It takes the place of the one before. */
	fun sheet(title: CharSequence, text: CharSequence? = null): Sheet {
		sheet?.dismiss()
		return Sheet(this, title, text).also { sheet = it }
	}
	protected fun closeSheet() {
		sheet?.dismiss()
		sheet = null
	}
	fun say(text: CharSequence) = Toast.makeText(this, text, Toast.LENGTH_LONG).show()

	fun copy(link: AnyLink) {
		getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(getString(R.string.app_name), link.canonical()))
		// Newer phones say so themselves.
		if(Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) say(getString(R.string.copied))
	}
	/** For what nobody else should see. */
	protected fun copySecret(text: String) {
		getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText(getString(R.string.app_name), text).apply {
			description.extras = PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
		})
		if(Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) say(getString(R.string.copied))
	}
	fun share(link: AnyLink) = startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, link.canonical()), null))
	/** Puts something at the top of the user's TV. The first time, that has to be connected with this phone. */
	fun sendToTv(what: Opened) {
		if(app.keeper.diary.link == null) return sheet(getString(R.string.tv_first), getString(R.string.tv_first_text)).button(getString(R.string.cancel))
			.button(getString(R.string.devices), true) { startActivity(Intent(this, SettingsActivity::class.java).putExtra(DEVICES, true)) }.show()
		say(getString(R.string.tv_sending))
		val app = app
		thread {
			val said = try { app.keeper.send(what); app.getString(R.string.tv_sent) } catch(e: IOException) { app.getString(R.string.tv_problem, e.message ?: e.toString()) }
			app.main.post { // also if they have left this screen
				Toast.makeText(app, said, Toast.LENGTH_LONG).show()
				app.changed()
			}
		}
	}
	/** Whether the TV can open it. Android does not know the type of every film. */
	protected fun forTv(link: AnyLink) = link !is Link || (!link.shared && Files.typeOf(link.name).let { it.startsWith("video/") || it.startsWith("audio/") || it == Files.UNKNOWN })
	/** The line for it in a menu, if there is a point in that. */
	protected fun Sheet.tv(what: Opened) {
		if(forTv(what.link)) row(getString(R.string.tv_send), R.drawable.ic_tv) { sendToTv(what) }
	}
	/** [group]: what is missing there is the newsgroup. [news]: there is a new version of the app. */
	fun settings(link: AnyLink? = null, group: Boolean = false, news: Boolean = false) = startActivity(Intent(this, SettingsActivity::class.java).putExtra(LINK, link?.canonical()).putExtra(GROUP, group).putExtra(NEWS, news))

	/**
	 * Opens a link, by the [title] that it has where it was found, see [Store.opened]. [from]: the library it is from, and
	 * [beside] what else can be played in the same folder there, if it is in one.
	 */
	fun open(link: AnyLink, title: String? = null, details: List<Pair<String, String>> = listOf(), from: LibraryLink? = null, beside: Folders.Beside = Folders.Beside.NONE) {
		opened(link, title)
		app.beside = beside
		if(store.server == null) settings(link) else startActivity(intent(link).putExtra(FROM, from?.canonical()).putExtra(DETAILS, flat(details)).putExtra(FOLDER, (link as? Link)?.let(beside::folderOf)))
	}
	// One that has no link of its own can only be found again where it is.
	protected fun opened(link: AnyLink, title: String?) = if(link is Link && link.shared) Unit else store.opened(link, title).forEach { if(app.keeper.diary.get(it.short) == null) app.posters.remove(Posters.name(it)) }
	protected fun flat(details: List<Pair<String, String>>): Array<String> = details.flatMap { it.toList() }.toTypedArray()
	/** Connects this phone with other devices of its user, if they say so. */
	protected fun join(link: String) = startActivity(Intent(this, SettingsActivity::class.java).putExtra(SYNC, link))
	/** The screen that shows what a link stands for. */
	fun intent(link: AnyLink): Intent = Intent(this, if(link is LibraryLink) LibraryActivity::class.java else if(Names.isSound(link.name)) MusicActivity::class.java else PlayerActivity::class.java).putExtra(LINK, link.canonical())
	fun showTransfers(upload: Boolean) = startActivity(Intent(this, HomeActivity::class.java).putExtra(HomeActivity.TAB, if(upload) R.id.tab_uploads else R.id.tab_downloads))

	/** Puts a bar at the top of the screen, no wider than [widest] dp. Returns how much is free to the left and to the right of it. */
	protected fun placeBar(bar: View, room: Insets, widest: Int): Pair<Int, Int> {
		val side = max(dp(10), (resources.displayMetrics.widthPixels - dp(widest)) / 2); val left = max(room.left + dp(10), side); val right = max(room.right + dp(10), side)
		bar.updateLayoutParams<FrameLayout.LayoutParams> { setMargins(left, room.top + dp(8), right, 0) }
		findViewById<Stage>(R.id.stage).fade(room.top + dp(40), room.bottom + dp(10))
		return Pair(left, right)
	}

	/**
	 * Fills a card for something to watch, except for its picture. [link] is null for a series, and [badge] says how long a film
	 * is, or how many parts a series has. Of an [album] and of a sound all of the picture is shown, because it is square.
	 */
	protected fun fillCard(card: View, link: AnyLink?, title: String, about: String, badge: String?, menu: (() -> Unit)?, album: Boolean = false, open: () -> Unit) {
		val file = link as? Link; val whole = album || (file != null && Names.isSound(file.name)); val share = file?.let(app::share) ?: 0f; val done = file != null && app.keeper.diary.get(file.short)?.done == true
		card.findViewById<TextView>(R.id.title).text = title
		card.findViewById<TextView>(R.id.details).text = about
		card.findViewById<TextView>(R.id.time).fill(badge)
		card.findViewById<ImageView>(R.id.cover).scaleType = if(whole) ImageView.ScaleType.FIT_CENTER else ImageView.ScaleType.CENTER_CROP
		card.findViewById<ImageView>(R.id.kind).setImageResource(if(file == null) R.drawable.ic_library else R.drawable.ic_play)
		card.findViewById<View>(R.id.seen).isVisible = done
		card.findViewById<ProgressBar>(R.id.watched).run {
			isVisible = !done && share > .005
			progress = (share * 1000).roundToInt()
		}
		card.findViewById<ImageButton>(R.id.about).run {
			isInvisible = menu == null
			contentDescription = getString(R.string.about, title)
			setOnClickListener { menu?.invoke() }
		}
		card.setOnClickListener { open() }
		card.setOnLongClickListener { menu?.invoke(); menu != null }
	}

	/** Fills a line for a song: its [number], and [artist] if that is not said elsewhere. */
	protected fun fillSong(line: View, number: Int?, title: String, artist: String?, length: String?, link: Link, menu: (() -> Unit)?, open: () -> Unit) {
		val now = app.music.now?.link?.id == link.id; val entry = app.keeper.diary.get(link.short)
		line.isActivated = now
		line.findViewById<TextView>(R.id.number).text = number?.let(NumberFormat.getIntegerInstance()::format).orEmpty()
		line.findViewById<TextView>(R.id.title).text = title
		line.findViewById<TextView>(R.id.details).fill(listOfNotNull(artist, entry?.takeIf { it.at > 0 }?.let(texts::left)).joinToString(Texts.DOT).ifEmpty { null })
		line.findViewById<TextView>(R.id.time).text = length.orEmpty()
		line.findViewById<View>(R.id.seen).isVisible = entry?.done == true
		line.findViewById<ImageButton>(R.id.about).run {
			isVisible = menu != null
			contentDescription = getString(R.string.about, title)
			setOnClickListener { menu?.invoke() }
		}
		line.contentDescription = if(now) getString(R.string.song_now, title) else null
		line.setOnClickListener { open() }
		line.setOnLongClickListener { menu?.invoke(); menu != null }
	}

	// --- Downloads ---

	fun downloadOf(link: Link): Transfer? = app.transfers.all.lastOrNull { !it.upload && it.link?.id == link.id }

	/** What a button for the download of a file says. [original]: there are smaller versions of it too. */
	protected fun downloadText(link: Link, original: Boolean = false): String {
		val t = downloadOf(link)
		return when {
			t == null -> getString(if(original) R.string.download_original else R.string.download_size, texts.size(link.length))
			t.state == Transfer.State.DONE -> getString(R.string.download_done)
			t.state == Transfer.State.PAUSED -> getString(R.string.download_paused, (t.share * 100).toInt())
			t.state == Transfer.State.FAILED -> getString(R.string.download_failed)
			t.state == Transfer.State.WAITING || !app.allowed -> getString(R.string.download_waits)
			else -> getString(R.string.download_at, (t.share * 100).toInt())
		}
	}
	/** What such a button does. */
	protected fun downloadOrShow(link: Link, title: String) {
		val t = downloadOf(link)
		if(t?.state == Transfer.State.DONE) openFile(t) else download(link, title)
	}

	/** Saves the whole file on the phone. [title]: what to call it if it has no name of its own. */
	fun download(link: Link, title: String) {
		if(store.server == null) {
			wanted = Pair(link, title)
			return settings()
		}
		if(downloadOf(link)?.let { it.state != Transfer.State.DONE } == true) return showTransfers(false)
		val name = Names.safe(link.name).ifEmpty { Names.safe(title).ifEmpty { getString(R.string.file) } }
		val room = app.files.room
		if(link.length > room) return sheet(getString(R.string.no_room), getString(R.string.no_room_text, texts.size(link.length), texts.size(room))).button(getString(R.string.close)).show()
		if(Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || store.ask) {
			saving = Pair(link, name)
			return pick(Intent(Intent.ACTION_CREATE_DOCUMENT).setType(Files.typeOf(name)).putExtra(Intent.EXTRA_TITLE, name), SAVE)
		}
		app.work.execute {
			val place = try { app.files.create(name) } catch(e: Exception) { // of many kinds, from another process
				return@execute runOnUiThread { say(e.message ?: e.toString()) }
			}
			app.main.post { begin(link, name, place) }
		}
	}
	private fun begin(link: Link, name: String, place: String) {
		app.transfers.download(link, name, place)
		askForNotes()
	}
	/** Lets the user choose files, or a place for one, with the phone's own screen for that. */
	protected fun pick(intent: Intent, code: Int) = try {
		@Suppress("DEPRECATION") // the newer way needs a library that nothing else here does
		startActivityForResult(intent.addCategory(Intent.CATEGORY_OPENABLE), code)
	} catch(e: ActivityNotFoundException) { say(getString(R.string.no_chooser)) }

	@Deprecated("Deprecated in Java")
	override fun onActivityResult(code: Int, result: Int, data: Intent?) {
		val (link, name) = saving.takeIf { code == SAVE } ?: return
		saving = null
		val place = data?.data?.takeIf { result == RESULT_OK } ?: return
		try { contentResolver.takePersistableUriPermission(place, Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_GRANT_WRITE_URI_PERMISSION) } catch(e: SecurityException) { /* until the phone is restarted, then */ }
		begin(link, name, place.toString())
	}

	/** Opens a file that was downloaded with whatever app there is for it. */
	fun openFile(t: Transfer) {
		val uri = t.place.toUri()
		app.work.execute {
			val problem = try { app.files.open(t.place).close(); null } catch(e: IOException) { e }
			runOnUiThread {
				if(isFinishing || isDestroyed) return@runOnUiThread
				if(problem is GoneException) return@runOnUiThread sheet(t.name, problem.message).button(getString(R.string.close)).button(getString(R.string.download_again), true) {
					app.transfers.remove(t.id)
					download(t.link!!, t.name)
				}.show()
				if(problem != null) return@runOnUiThread say(problem.message.orEmpty())
				try {
					startActivity(Intent(Intent.ACTION_VIEW).setDataAndType(uri, contentResolver.getType(uri) ?: Files.typeOf(t.name)).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
				} catch(e: ActivityNotFoundException) { say(getString(R.string.no_app)) }
			}
		}
	}

	/** How far uploads and downloads are is shown in a notification, if there may be any. */
	fun askForNotes() {
		if(Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)
			requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), NOTES)
	}

	companion object {
		const val LINK = "link"
		const val GROUP = "group"
		const val DETAILS = "details"
		const val FROM = "from"
		const val FOLDER = "folder"
		const val SYNC = "sync"
		const val DEVICES = "devices"
		const val NEWS = "news"
		const val SAVE = 1
		const val NOTES = 9
		val SPEEDS = mapOf(R.id.speed_half to .5f, R.id.speed_1 to 1f, R.id.speed_quarter to 1.25f, R.id.speed_more to 1.5f, R.id.speed_2 to 2f)

		/** Finds a link in a text. A [LinkException] says why there is none. */
		fun find(text: String): AnyLink = Link.parseAny(Link.find(text) ?: text)
	}
}
