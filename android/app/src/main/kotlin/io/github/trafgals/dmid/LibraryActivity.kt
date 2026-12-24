package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.content.res.Configuration
import android.graphics.Bitmap
import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import android.os.Bundle
import android.os.SystemClock
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.isInvisible
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.core.widget.doAfterTextChanged
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Cover
import io.github.trafgals.dmid.core.FirstCover
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Pictures
import java.io.IOException
import java.util.concurrent.Executors
import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.math.min

/** Shows what is in a library, and plays what the viewer picks. */
class LibraryActivity : Screen() {
	private lateinit var link: LibraryLink
	private lateinit var search: EditText
	private lateinit var list: RecyclerView
	private lateinit var grid: GridLayoutManager
	private lateinit var backdrop: BackdropView
	private var room = Insets.NONE
	// Other threads look at it to see whether their work is still needed.
	@Volatile private var use: Line.Use? = null
	private var library: Library? = null
	private var lookedAt = 0L
	private var problem: IOException? = null
	/** Reads the list by itself when the phone has another network, if it could not be read before. */
	private val comeback by lazy { app.networks.Comeback() }
	/** What the files are sorted by: nothing, one of a few things, or [DETAIL] and the name of one. */
	private var order = ""
	private val shelf by lazy { Shelf() }

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		link = Link.parseAny(intent.getStringExtra(LINK)!!) as LibraryLink
		order = state?.getString("order").orEmpty()
		setContentView(R.layout.library)
		backdrop = findViewById(R.id.backdrop)
		search = findViewById(R.id.search)
		search.doAfterTextChanged {
			findViewById<View>(R.id.clear).isVisible = !it.isNullOrEmpty()
			shelf.filter()
			list.scrollToPosition(0)
		}
		search.onEnter { list.requestFocus() }
		findViewById<View>(R.id.back).setOnClickListener { finish() }
		findViewById<View>(R.id.clear).setOnClickListener { search.setText("") }
		findViewById<View>(R.id.sort).setOnClickListener { chooseOrder() }
		grid = GridLayoutManager(this, 2)
		grid.spanSizeLookup = object : GridLayoutManager.SpanSizeLookup() {
			override fun getSpanSize(position: Int) = if(position == 0) grid.spanCount else 1
		}
		list = findViewById(R.id.files)
		list.itemAnimator = null
		list.layoutManager = grid
		list.adapter = shelf
		name(store.title(link))
		edgeToEdge { room, _ ->
			this.room = room
			arrange()
		}
	}
	override fun onSaveInstanceState(state: Bundle) {
		super.onSaveInstanceState(state)
		state.putString("order", order)
	}
	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		arrange()
		shelf.refresh() // the covers have another size
	}

	private fun arrange() {
		val (left, right) = placeBar(findViewById(R.id.bar), room, WIDEST)
		list.setPadding(left - dp(5), room.top + dp(74), right - dp(5), room.bottom + dp(16))
		grid.spanCount = max(2, min(resources.configuration.screenWidthDp, WIDEST) / 200)
	}
	private fun name(title: String) {
		setTitle(title.ifEmpty { getString(R.string.library) })
		findViewById<TextView>(R.id.name).text = getTitle()
	}

	override fun onStart() {
		super.onStart()
		use = app.line.take() ?: return finish()
		shelf.refresh() // covers that were not there yet, and what was watched
		if(library == null || problem != null || SystemClock.elapsedRealtime() - lookedAt > 60000) look()
	}
	override fun onStop() {
		super.onStop()
		comeback.forget()
		use?.close()
		use = null
	}
	override fun onDestroy() {
		super.onDestroy()
		shelf.close()
	}

	override fun changed() {
		comeback.check()
		shelf.comeback.check()
	}

	/** Reads the list, or finds out whether there is a newer one. */
	private fun look() {
		val use = use ?: return; val current = library
		findViewById<View>(R.id.looking).isVisible = current == null
		comeback.forget()
		show(null)
		use.pool.retry()
		thread {
			val (found, why) = try { Pair(Library.fetch(link, use.pool, store.revision(link), current) { this.use === use }, null) } catch(e: IOException) {
				comeback.failed()
				Pair(null, e)
			}
			runOnUiThread {
				if(this.use !== use) return@runOnUiThread
				findViewById<View>(R.id.looking).isVisible = false
				if(why != null) {
					show(why)
					return@runOnUiThread comeback.plan(::look)
				}
				lookedAt = SystemClock.elapsedRealtime()
				if(found === current) return@runOnUiThread
				library = found!!
				shelf.colours.list(found.cover ?: found.files.firstNotNullOfOrNull { it.cover })
				store.setRevision(link, found.revision)
				store.setTitle(link, found.title)
				name(found.title)
				val several = found.files.size > 1
				search.isInvisible = !several
				findViewById<View>(R.id.name).isVisible = !several
				findViewById<View>(R.id.sort).isVisible = several
				shelf.sort()
			}
		}
	}

	private fun show(problem: IOException?) {
		if(this.problem === problem) return
		this.problem = problem
		shelf.notifyItemChanged(0)
		if(problem != null) list.scrollToPosition(0)
	}

	private fun chooseOrder() {
		val library = library ?: return
		// What enough files have can be used to sort them.
		val names = library.files.flatMap { f -> f.details.map { it.first }.distinct() }.groupingBy { it }.eachCount().filterValues { it >= library.files.size / 2.0 }.keys.take(30)
		val sheet = sheet(getString(R.string.order))
		for((key, text) in listOf("" to getString(R.string.order_library), TITLE to getString(R.string.order_title), LENGTH to getString(R.string.order_length), SIZE to getString(R.string.order_size)) + names.map { DETAIL + it to it })
			sheet.row(text, checked = key == order) {
				order = key
				shelf.sort()
				// To the files, past what is above them. Not to the exact pixel: then the list would take
				// the entry above for one that has got lost, and bring it back with the next cover.
				grid.scrollToPositionWithOffset(1, -1)
			}
		sheet.show()
	}

	private fun title(f: LibraryFile) = f.title.ifEmpty { getString(R.string.untitled) }
	private fun length(f: LibraryFile) = if(f.duration > 0) f.duration * 1000 else store.duration(f.link)

	private fun play(f: LibraryFile, picture: Bitmap?) {
		// Until there is one of the film itself
		if(picture != null && !app.posters.has(Posters.name(f.link))) app.work.execute { app.posters.keep(Posters.name(f.link), picture) }
		open(f.link, title(f), f.details)
	}
	private fun about(f: LibraryFile, picture: Bitmap?) {
		val sheet = sheet(title(f), listOfNotNull(texts.time(length(f)), texts.size(f.link.length)).joinToString(Texts.DOT))
		for((name, value) in f.details) sheet.with(R.layout.detail) {
			it.setPadding(dp(22), dp(4), dp(22), dp(4))
			it.findViewById<TextView>(R.id.name).text = name
			it.findViewById<TextView>(R.id.value).text = value
		}
		sheet.row(getString(R.string.watch), R.drawable.ic_play) { play(f, picture) }
			.row(downloadText(f.link), R.drawable.ic_down) { downloadOrShow(f.link, title(f)) }
			.row(getString(R.string.share), R.drawable.ic_share) { share(f.link) }
			.row(getString(R.string.copy), R.drawable.ic_copy) { copy(f.link) }.show()
	}

	class Holder(view: View) : RecyclerView.ViewHolder(view) {
		val cover: ImageView = view.findViewById(R.id.cover)
		/** What it is for now. */
		var link: Link? = null
		var picture: Bitmap? = null
	}

	/** First the library itself, then the files that match the search. */
	private inner class Shelf : RecyclerView.Adapter<Holder>() {
		private var all = listOf<LibraryFile>()
		private var shown = listOf<LibraryFile>()
		/** The colours behind everything */
		val colours = FirstCover<Bitmap> {
			if(it == null) return@FirstCover backdrop.show(Backdrop.PLAIN)
			backdrop.show(it)
			app.work.execute { app.posters.keep(Posters.name(link), it) } // for the list of what was opened before
		}
		private val threads = Executors.newFixedThreadPool(4)
		private val pictures = Pictures<Holder, Cover, Bitmap>(threads, app.main::post, (Runtime.getRuntime().maxMemory() / 8 / 1024).toInt(), { it.byteCount / 1024 + 1 }, ::load, ::arrived)
		/** The library's own cover, if it could not be had. */
		private var missing: Link? = null
		/** Asks for the covers that are not there when the phone has another network. */
		val comeback = app.networks.Comeback()

		fun sort() {
			val files = library?.files ?: return
			all = when(order) {
				"" -> files
				LENGTH -> files.sortedByDescending(::length)
				SIZE -> files.sortedByDescending { it.link.length }
				TITLE -> files.sortedByText(::title)
				else -> files.sortedByText { f -> f.details.firstOrNull { DETAIL + it.first == order }?.second }
			}
			filter()
		}
		/** Like people sort: 9 comes before 10. What there is no text for comes last. */
		private fun List<LibraryFile>.sortedByText(text: (LibraryFile) -> String?): List<LibraryFile> {
			val collator = Collator.getInstance().apply { (this as? RuleBasedCollator)?.numericCollation = true }
			return map { f -> Pair(text(f)?.let(collator::getCollationKey), f) }.sortedWith(compareBy(nullsLast()) { it.first }).map { it.second }
		}
		fun filter() {
			val words = search.text.toString().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
			shown = if(words.isEmpty()) all else all.filter { it.matches(words) }
			refresh()
		}
		@SuppressLint("NotifyDataSetChanged") // any number of them can come, go or move
		fun refresh() = notifyDataSetChanged()

		override fun getItemCount() = shown.size + 1
		override fun getItemViewType(position: Int) = if(position == 0) R.layout.library_head else R.layout.card
		override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(LayoutInflater.from(parent.context).inflate(type, parent, false))

		override fun onBindViewHolder(h: Holder, position: Int) {
			if(position == 0) return head(h)
			val f = shown[position - 1]
			val about = f.details.map { it.second }.filter { it.length <= 40 && '\n' !in it }.take(2).joinToString(Texts.DOT).ifEmpty { texts.size(f.link.length) }
			fillCard(h.itemView, f.link, title(f), about, length(f), { about(f, h.picture) }) { play(f, h.picture) }
			want(h, f.cover, (list.width - list.paddingLeft - list.paddingRight) / grid.spanCount - dp(22))
		}

		private fun head(h: Holder) {
			fun <T : View> part(id: Int): T = h.itemView.findViewById(id)
			val library = library; val problem = problem
			part<View>(R.id.problem).isVisible = problem != null
			part<TextView>(R.id.message).fill(problem?.run { message ?: toString() }?.let { if(library == null) it else getString(R.string.library_old, it) })
			part<View>(R.id.action).setOnClickListener { look() }
			part<View>(R.id.server).run {
				isVisible = problem is NntpException
				setOnClickListener {
					settings(link)
					finish()
				}
			}
			part<View>(R.id.about).isVisible = library != null
			if(library == null) return
			val room = list.width - list.paddingLeft - list.paddingRight; val wide = room > dp(600)
			part<LinearLayout>(R.id.about).orientation = if(wide) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL
			part<View>(R.id.words).updateLayoutParams<LinearLayout.LayoutParams> {
				width = if(wide) 0 else ViewGroup.LayoutParams.MATCH_PARENT
				weight = if(wide) 1f else 0f
			}
			val width = if(wide) min(dp(380), room * 2 / 5) else ViewGroup.LayoutParams.MATCH_PARENT
			// Whoever searches wants to see what was found, not what the library is about.
			val whole = search.text.isBlank()
			part<TextView>(R.id.title).fill(library.title.ifEmpty { getString(R.string.library) }.takeIf { whole })
			part<TextView>(R.id.details).fill(library.details.joinToString("\n") { getString(R.string.detail, it.first, it.second) }.takeIf { whole })
			part<View>(R.id.share).isVisible = whole
			part<TextView>(R.id.count).text = when {
				library.files.isEmpty() -> getString(R.string.library_empty)
				shown.isEmpty() -> getString(R.string.nothing_found)
				shown.size < library.files.size -> resources.getQuantityString(R.plurals.found, library.files.size, shown.size, library.files.size)
				else -> resources.getQuantityString(R.plurals.files, shown.size, shown.size)
			}
			part<View>(R.id.share).setOnClickListener { share(LibraryLink(link.key, library.title)) }
			want(h, library.cover, if(wide) width else room - dp(28))
			part<View>(R.id.frame).run {
				// Room is kept for one that may still come, not for one that is lost.
				isVisible = whole && library.cover != null && (h.picture != null || library.cover?.id != missing?.id)
				updateLayoutParams { this.width = width }
			}
		}

		private fun want(h: Holder, cover: Link?, width: Int) {
			h.link = cover
			if(cover == null) pictures.forget(h)
			val picture = cover?.let { pictures.want(h, Cover(it, width)) }
			show(h, picture)
			if(picture != null) colours.arrived(cover, picture)
		}
		/** The [picture] that a place wanted has come, or null if it cannot be had. */
		private fun arrived(h: Holder, picture: Bitmap?) {
			show(h, picture)
			if(picture == null) comeback.plan(::refresh)
			colours.arrived(h.link, picture)
			if(h.itemViewType != R.layout.library_head) return
			missing = h.link.takeIf { picture == null }
			h.itemView.findViewById<View>(R.id.frame).isVisible = picture != null && search.text.isBlank()
		}
		private fun show(h: Holder, picture: Bitmap?) {
			h.picture = picture
			h.cover.setImageBitmap(picture)
		}
		override fun onViewRecycled(h: Holder) = pictures.forget(h)

		private fun load(cover: Cover): Bitmap? {
			val use = use ?: return null
			// A cover that does not come is no reason for a message.
			val data = try { Library.readAll(cover.link, use.pool, 1) { this@LibraryActivity.use === use } } catch(e: IOException) {
				comeback.failed()
				return null
			}
			return decode(data, cover.width, cover.width * 9 / 16)
		}

		fun close() { threads.shutdownNow() }
	}

	private companion object {
		const val WIDEST = 1080
		const val TITLE = "title"
		const val LENGTH = "length"
		const val SIZE = "size"
		const val DETAIL = "detail "
	}
}
