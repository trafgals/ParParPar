package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.icu.text.CollationKey
import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageButton
import android.widget.ImageView
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.isInvisible
import androidx.core.view.isVisible
import androidx.core.widget.doAfterTextChanged
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Folders
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryException
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.Names
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.NntpException
import java.io.IOException
import java.util.concurrent.CancellationException
import kotlin.concurrent.thread
import kotlin.math.min

/** One of the folders of a library, as its owner has them. There can be millions of files in all of them. */
class FolderActivity : Screen() {
	private lateinit var link: LibraryLink
	private lateinit var path: String
	private lateinit var search: EditText
	private lateinit var list: RecyclerView
	private val shelf = Shelf()
	// Other threads look at these to see whether their work is still needed.
	@Volatile private var use: Line.Use? = null
	@Volatile private var searches = 0
	private val comeback by lazy { app.networks.Comeback() }

	/** What was read of the folder, and with which number it goes on. [next] is -1 for its beginning, and null if that is all. */
	private class Listing(val folders: Folders) {
		var items = listOf<Folders.Item>()
		var next: Long? = -1
	}
	private var listing: Listing? = null
	/** What a search in the folder and all below it has found. */
	private class Found(val words: List<String>) {
		var items = listOf<Folders.Item>()
		/** Whether all was looked at, or enough found, and whether there may be more. */
		var over = false
		var more = false
		var lost = false // it could not go on
	}
	private var found: Found? = null
	private var order = ""
	private var reading = false
	private var problem: IOException? = null

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		link = Link.recall(intent.getStringExtra(LINK)!!) as LibraryLink
		path = intent.getStringExtra(PATH).orEmpty()
		order = state?.getString("order").orEmpty()
		setContentView(R.layout.library)
		title = path.substringAfterLast('/').let(Library::oneLine).ifEmpty { store.title(link).ifEmpty { getString(R.string.folders) } }
		findViewById<TextView>(R.id.name).text = title
		search = findViewById(R.id.search)
		search.setHint(R.string.search_names)
		search.doAfterTextChanged {
			findViewById<View>(R.id.clear).isVisible = !it.isNullOrEmpty()
			look()
		}
		search.onEnter { list.requestFocus() }
		findViewById<View>(R.id.back).setOnClickListener { finish() }
		findViewById<View>(R.id.clear).setOnClickListener { search.setText("") }
		findViewById<View>(R.id.sort).setOnClickListener { chooseOrder() }
		list = findViewById(R.id.files)
		list.itemAnimator = null
		list.layoutManager = LinearLayoutManager(this)
		list.adapter = shelf
		edgeToEdge { room, _ ->
			this.room = room
			arrange()
		}
	}
	private var room = Insets.NONE
	private fun arrange() {
		val (left, right) = placeBar(findViewById(R.id.bar), room, WIDEST)
		list.setPadding(left - dp(5), room.top + dp(74), right - dp(5), room.bottom + dp(16))
	}
	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		arrange()
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putString("order", order)
	}

	override fun onStart() {
		super.onStart()
		use = app.line.take() ?: return finish()
		shelf.refresh() // what was watched, and what plays
		if(listing == null || problem != null) again()
		else if(found?.over == false) look()
	}
	override fun onStop() {
		super.onStop()
		searches++
		reading = false
		comeback.forget()
		use?.close()
		use = null
	}

	private var playing: String? = null
	private var watched = 0
	override fun changed() {
		comeback.check()
		val song = app.music.now?.link?.id
		if(watched == app.watched && playing == song) return
		watched = app.watched
		playing = song
		shelf.refresh()
	}

	/** Reads the folder: all of it at once, unless it is very long. Then it goes on as somebody scrolls down. */
	private fun read() {
		val use = use ?: return; val before = listing
		if(reading || before?.next == null && before != null) return
		reading = true
		show(null)
		comeback.forget()
		comeback.begin()
		use.pool.retry()
		findViewById<View>(R.id.looking).isVisible = before == null
		thread {
			val wanted = { this.use === use }; var why: IOException? = null; var now: Listing? = null; val new = ArrayList<Folders.Item>(); var next = before?.next
			try {
				now = before ?: Listing(folders(use, wanted)).also { next = it.next }
				do {
					val some = now.folders.list(path, next!!.takeIf { it >= 0 }, STEP, use.pool, wanted)
					new.addAll(some.items)
					next = some.next
				} while(next != null && before == null && new.size < FEW)
			} catch(e: IOException) { why = e } catch(e: CancellationException) { why = IOException(e) }
			runOnUiThread {
				if(this.use !== use) return@runOnUiThread
				reading = false
				findViewById<View>(R.id.looking).isVisible = false
				if(why != null) {
					show(why)
					return@runOnUiThread comeback.plan(::read)
				}
				listing = now!!.also {
					it.items += new
					it.next = next
				}
				if(before == null) controls()
				shelf.sort()
				if(before == null && search.text.isNotBlank()) look()
			}
		}
	}
	/** The owner may have published another list since, or the phone has ended the app, and there is none. */
	private fun folders(use: Line.Use, wanted: () -> Boolean): Folders {
		val known = app.library?.takeIf { it.first == link.id }?.second
		val library = if(known?.folders != null && !app.aged) known else try {
			Library.fetch(link, use.pool, store.revision(link), known, wanted).also { new -> app.main.post {
				app.library = Pair(link.id, new)
				store.setRevision(link, new.revision)
			} }
		} catch(e: IOException) {
			// The one from before is better than nothing. Another look can wait, or every folder would take that long.
			known?.also { app.main.post { if(app.library?.second === known) app.library = app.library } } ?: throw e
		}
		return library.folders ?: throw LibraryException(getString(R.string.folder_gone))
	}
	private fun controls() {
		val several = (listing?.items?.size ?: 0) > 0
		search.isInvisible = !several
		findViewById<View>(R.id.name).isVisible = !several
		findViewById<View>(R.id.sort).isVisible = several && listing?.next == null
	}

	/** Looks for what was typed in the names, here and in all folders below. That can take a while, so it shows what there is already. */
	private fun look() {
		val number = ++searches; val words = search.text.toString().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
		val use = use; val folders = listing?.folders
		findViewById<View>(R.id.looking).isVisible = false
		if(words.isEmpty() || use == null || folders == null) {
			val before = found
			found = null
			if(before != null) {
				// It is not about what is shown now.
				comeback.forget()
				show(null)
				shelf.sort()
				list.scrollToPosition(0)
			}
			return
		}
		val mine = found?.takeIf { it.words == words && it.over && !it.lost } ?: Found(words)
		found = mine
		show(null)
		shelf.sort()
		list.scrollToPosition(0)
		if(mine.over) return
		comeback.forget()
		comeback.begin()
		findViewById<View>(R.id.looking).isVisible = true
		thread {
			val wanted = { this.use === use && searches == number }; var from: Long? = null; var why: IOException? = null
			try {
				Thread.sleep(300) // somebody is still typing
				var all = 0
				while(wanted()) {
					val some = folders.search(path, words, from, min(200, MOST - all), 700, use.pool, wanted)
					all += some.items.size
					from = some.next
					val over = from == null || all >= MOST
					runOnUiThread {
						if(!wanted()) return@runOnUiThread
						mine.items += some.items
						mine.over = over
						mine.more = from != null
						if(over || mine.items.isNotEmpty()) findViewById<View>(R.id.looking).isVisible = false
						shelf.sort()
					}
					if(over) break
				}
			} catch(e: IOException) { why = e } catch(e: CancellationException) { return@thread }
			if(why != null) runOnUiThread {
				if(!wanted()) return@runOnUiThread
				findViewById<View>(R.id.looking).isVisible = false
				mine.over = true
				mine.lost = true
				show(why)
				comeback.plan(::look)
			}
		}
	}

	private fun show(problem: IOException?) {
		if(this.problem === problem) return
		this.problem = problem
		shelf.refresh()
		if(problem != null && (listing == null || found != null)) list.scrollToPosition(0)
	}
	private fun again() = if(listing == null || search.text.isBlank()) read() else look()

	private fun chooseOrder() {
		val sheet = sheet(getString(R.string.order))
		for((key, text) in listOf("" to R.string.name, DATE to R.string.date, SIZE to R.string.order_size)) sheet.row(getString(text), checked = key == order) {
			order = key
			shelf.sort()
			list.scrollToPosition(0)
		}
		sheet.show()
	}

	private fun name(i: Folders.Item) = Library.oneLine(i.name).ifEmpty { getString(R.string.file) }
	private fun playable(i: Folders.Item) = Folders.Beside.canPlay(i)
	private fun picture(i: Folders.Item) = i.link != null && i.length < LARGEST && Files.typeOf(i.name).startsWith("image/")
	private fun facts(i: Folders.Item) = listOfNotNull(texts.size(i.length), i.time.takeIf { it > 0 }?.let(texts::day))

	private fun open(i: Folders.Item) {
		if(i.folder) startActivity(Intent(this, FolderActivity::class.java).putExtra(LINK, link.canonical()).putExtra(PATH, i.inside))
		else if(!playable(i)) about(i)
		else {
			// What comes after it: whatever else can be played, as it is on the screen, and then what is not there yet.
			val listing = listing!!; val beside = Folders.Beside.of(shelf.shown, listing.folders, path, if(found == null) listing.next else null, getString(R.string.folder), getString(R.string.file))
			open(i.link!!, name(i), where(i), LibraryLink(link.key, store.title(link)), beside)
		}
	}
	private fun where(i: Folders.Item) = if(i.path.isEmpty()) listOf() else listOf(Pair(getString(R.string.folder), Library.oneLine(i.path)))
	private fun about(i: Folders.Item) {
		val file = i.link; val sheet = sheet(name(i), (facts(i) + where(i).map { it.second }).joinToString(Texts.DOT)); val use = use
		if(file == null) return sheet.button(getString(R.string.close)).show()
		if(picture(i) && use != null) sheet.with(R.layout.picture) { v -> show(file, v, use) }
		if(playable(i)) sheet.row(getString(if(Names.isSound(i.name)) R.string.listen else R.string.watch), R.drawable.ic_play) { open(i) }
		sheet.row(downloadText(file), R.drawable.ic_down) { downloadOrShow(file, name(i)) }
		// A small file has no link of its own: it is in the same upload as others.
		if(!file.shared) sheet.row(getString(R.string.share), R.drawable.ic_share) { share(file) }.row(getString(R.string.copy), R.drawable.ic_copy) { copy(file) }
		if(playable(i)) sheet.tv(Opened(file, name(i), link.short))
		sheet.show()
	}
	private fun show(file: Link, v: View, use: Line.Use) {
		val side = min(resources.displayMetrics.widthPixels, resources.displayMetrics.heightPixels)
		thread {
			val picture: Bitmap? = try { decode(Library.readAll(file, use.pool, 1) { this.use === use && !isDestroyed }, side, side) } catch(e: IOException) { null } catch(e: CancellationException) { null }
			runOnUiThread {
				v.findViewById<View>(R.id.looking).isVisible = false
				v.findViewById<ImageView>(R.id.cover).run {
					isVisible = picture != null
					setImageBitmap(picture)
				}
				v.findViewById<View>(R.id.message).isVisible = picture == null
			}
		}
	}

	class Holder(view: View) : RecyclerView.ViewHolder(view)

	/** First what the folder is, then what is in it, or what was found. */
	private inner class Shelf : RecyclerView.Adapter<Holder>() {
		var shown = listOf<Folders.Item>()
			private set
		private val more get() = if(found == null) listing?.next != null && listing != null else found?.over == false && shown.isNotEmpty()

		@SuppressLint("NotifyDataSetChanged") // any number of them can come, go or move
		fun refresh() = notifyDataSetChanged()
		fun sort() {
			val listing = listing
			shown = found?.items ?: if(listing == null) listOf() else if(listing.next != null) listing.items else {
				// Like people sort: 9 comes before 10.
				val collator = Collator.getInstance().apply { (this as? RuleBasedCollator)?.numericCollation = true }
				listing.items.map { Pair(it, collator.getCollationKey(it.name)) }.sortedWith(compareByDescending<Pair<Folders.Item, CollationKey>> { it.first.folder }
					.thenByDescending { (i) -> if(order == DATE) i.time else if(order == SIZE) i.length else 0 }.thenBy { it.second }).map { it.first }
			}
			refresh()
		}

		override fun getItemCount() = 1 + shown.size + if(more) 1 else 0
		override fun getItemViewType(position: Int) = if(position == 0) R.layout.library_head else if(position <= shown.size) R.layout.file else R.layout.reading
		override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(LayoutInflater.from(parent.context).inflate(type, parent, false))
		override fun onBindViewHolder(h: Holder, position: Int) {
			if(position == 0) return head(h.itemView)
			if(position > shown.size) {
				// Whoever sees it wants to see what comes next.
				val problem = problem
				if(found == null && problem == null) list.post(::read)
				h.itemView.findViewById<View>(R.id.coming).isVisible = problem == null
				h.itemView.findViewById<TextView>(R.id.message).fill(problem?.run { message ?: toString() })
				return h.itemView.findViewById<View>(R.id.action).run {
					isVisible = problem != null
					setOnClickListener { again() }
				}
			}
			fill(h.itemView, shown[position - 1])
		}

		private fun head(v: View) {
			fun <T : View> part(id: Int): T = v.findViewById(id)
			val listing = listing; val found = found
			val problem = problem.takeIf { listing?.next == null || found != null } // otherwise it is said below, where somebody waits for more
			part<View>(R.id.problem).isVisible = problem != null
			part<TextView>(R.id.message).fill(problem?.run { message ?: toString() })
			part<View>(R.id.action).setOnClickListener { again() }
			part<View>(R.id.server).run {
				isVisible = problem is NntpException
				setOnClickListener { settings() }
			}
			part<View>(R.id.about).isVisible = listing != null
			for(id in listOf(R.id.share, R.id.tv_send)) part<View>(id).isVisible = false // both are for the whole library
			part<TextView>(R.id.title).fill(title.takeIf { found == null })
			part<TextView>(R.id.details).fill(path.substringBeforeLast('/', "").takeIf { found == null }?.let(Library::oneLine))
			if(listing == null) return
			val n = shown.size
			part<TextView>(R.id.count).text = when {
				found != null && !found.over -> if(n == 0) getString(R.string.searching) else resources.getQuantityString(R.plurals.results_yet, n, n)
				found?.lost == true -> resources.getQuantityString(R.plurals.results, n, n)
				found != null && n == 0 -> getString(R.string.folder_nothing)
				found?.more == true -> resources.getQuantityString(R.plurals.results_most, n, n)
				found != null -> resources.getQuantityString(R.plurals.results, n, n)
				listing.next != null -> resources.getQuantityString(R.plurals.entries_first, n, n)
				n == 0 -> getString(R.string.folder_empty)
				else -> resources.getQuantityString(R.plurals.entries, n, n)
			}
		}

		private fun fill(v: View, i: Folders.Item) {
			val name = name(i); val file = i.link; val now = file != null && file.id == playing
			v.isActivated = now
			v.findViewById<ImageView>(R.id.kind).setImageResource(when {
				i.folder -> R.drawable.ic_folder
				Names.isSound(i.name) -> R.drawable.ic_music
				Names.isVideo(i.name) -> R.drawable.ic_play
				Files.typeOf(i.name).startsWith("image/") -> R.drawable.ic_picture
				else -> R.drawable.ic_file
			})
			v.findViewById<TextView>(R.id.title).text = name
			v.findViewById<TextView>(R.id.details).fill((listOfNotNull(Library.oneLine(i.path).takeIf { found != null && it.isNotEmpty() }) + if(i.folder) listOf() else facts(i)).joinToString(Texts.DOT))
			v.findViewById<View>(R.id.seen).isVisible = file != null && !file.shared && app.keeper.diary.get(file.short)?.done == true
			v.findViewById<ImageButton>(R.id.about).run {
				isVisible = !i.folder
				contentDescription = getString(R.string.about, name)
				setOnClickListener { about(i) }
			}
			v.contentDescription = if(now) getString(R.string.song_now, name) else if(i.folder) getString(R.string.folder_named, name) else null
			v.setOnClickListener { open(i) }
			v.setOnLongClickListener { if(!i.folder) about(i); !i.folder }
		}
	}

	companion object {
		const val PATH = "path"
		private const val WIDEST = 860
		private const val DATE = "date"
		private const val SIZE = "size"
		/** Up to so many entries, a folder is read as a whole, and can be sorted. After that, so many more at a time. */
		private const val FEW = 5000
		private const val STEP = 1000
		/** What a search finds at most */
		private const val MOST = 1000
		/** Pictures up to this size are shown at once, in bytes. */
		private const val LARGEST = 32L shl 20
	}
}
