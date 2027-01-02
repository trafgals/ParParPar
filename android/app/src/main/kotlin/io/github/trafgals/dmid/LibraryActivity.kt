package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.icu.text.Collator
import android.icu.text.RuleBasedCollator
import android.os.Bundle
import android.os.Parcelable
import android.os.SystemClock
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.RadioButton
import android.widget.Switch
import android.widget.TextView
import androidx.core.graphics.Insets
import androidx.core.view.ViewCompat
import androidx.core.view.isInvisible
import androidx.core.view.isVisible
import androidx.core.view.updateLayoutParams
import androidx.core.widget.doAfterTextChanged
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Backdrop
import io.github.trafgals.dmid.core.Category
import io.github.trafgals.dmid.core.Cover
import io.github.trafgals.dmid.core.FirstCover
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Line
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Opened
import io.github.trafgals.dmid.core.Pictures
import io.github.trafgals.dmid.core.Section
import java.io.IOException
import java.util.concurrent.CancellationException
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
	/** The section that somebody has chosen */
	private var chosen: Category? = null
	/** The one that is shown: that, or the first. Null if there is nothing in the library. */
	private val section: Section? get() = library?.sections?.run { firstOrNull { it.category == chosen } ?: firstOrNull() }
	private val files get() = section?.let { library!!.files(it.category) }.orEmpty()
	/** The series that is open, or null for all of the section. */
	private var series: String? = null
	private fun parts(series: String) = section?.let { library!!.parts(it.category, series) }.orEmpty()
	private val album get() = series?.let { Library.isAlbum(parts(it)) } == true
	/** Where the list was when somebody has opened that. */
	private var place: Parcelable? = null
	private var watched = 0
	/** The song that is marked as playing */
	private var playing: String? = null
	private val shelf by lazy { Shelf() }

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		link = Link.recall(intent.getStringExtra(LINK)!!) as LibraryLink
		order = state?.getString("order").orEmpty()
		series = state?.getString("series")
		chosen = state?.getString("section")?.let(Category::valueOf)
		setContentView(R.layout.library)
		backdrop = findViewById(R.id.backdrop)
		search = findViewById(R.id.search)
		search.doAfterTextChanged {
			findViewById<View>(R.id.clear).isVisible = !it.isNullOrEmpty()
			shelf.filter()
			list.scrollToPosition(0)
		}
		search.onEnter { list.requestFocus() }
		findViewById<View>(R.id.back).setOnClickListener { if(series != null) enter(null) else finish() }
		findViewById<View>(R.id.clear).setOnClickListener { search.setText("") }
		findViewById<View>(R.id.sort).setOnClickListener { chooseOrder() }
		grid = GridLayoutManager(this, 2)
		grid.spanSizeLookup = object : GridLayoutManager.SpanSizeLookup() {
			override fun getSpanSize(position: Int) = if(shelf.getItemViewType(position) == R.layout.card) 1 else grid.spanCount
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
		state.putString("series", series)
		state.putString("section", chosen?.name)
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
		shelf.check()
		val song = app.music.now?.link?.id
		if(watched == app.watched && playing == song) return
		watched = app.watched
		playing = song
		shelf.refresh()
	}

	/** Counts what [look] was asked for. Only the last one is still needed. */
	@Volatile private var looks = 0
	/** Reads the list of what is shown, or finds out whether there is a newer one. */
	private fun look() {
		val use = use ?: return; val current = library; val chosen = chosen; val number = ++looks
		findViewById<View>(R.id.looking).isVisible = current == null || section?.read == false
		comeback.forget()
		comeback.begin()
		show(null)
		use.pool.retry()
		thread {
			val wanted = { this.use === use && looks == number }
			val (found, why) = try {
				val now = Library.fetch(link, use.pool, store.revision(link), current, wanted)
				val section = now.sections.run { firstOrNull { it.category == chosen } ?: firstOrNull() }
				Pair(if(section == null) now else now.with(section.category, use.pool, wanted), null)
			} catch(e: IOException) { Pair(null, e) } catch(e: CancellationException) { Pair(null, IOException(e)) }
			runOnUiThread {
				if(!wanted()) return@runOnUiThread
				findViewById<View>(R.id.looking).isVisible = false
				if(why != null) {
					show(why)
					return@runOnUiThread comeback.plan(::look)
				}
				lookedAt = SystemClock.elapsedRealtime()
				app.library = Pair(link.id, found!!)
				if(found === current) return@runOnUiThread
				library = found
				if(found.revision != current?.revision || found.hash != current.hash) {
					val cover = found.cover ?: found.files.firstNotNullOfOrNull { it.cover }
					shelf.colours.list(cover)
					store.setRevision(link, found.revision)
					store.setTitle(link, found.title)
					app.keeper.opened(Opened(LibraryLink(link.key, found.title), found.title, cover = cover))
				}
				if(series?.let(::parts)?.isEmpty() == true) series = null
				named()
				controls()
				shelf.sort()
			}
		}
	}

	private fun named() {
		name(series ?: library?.title ?: store.title(link))
		onBack(if(series == null) null else ({ enter(null) }))
	}
	/** Nobody has to search or sort one file. */
	private fun controls() {
		val several = (section?.size ?: 0) > 1
		search.isInvisible = !several
		if(!several && search.text.isNotEmpty()) search.setText("") // or it would still count
		findViewById<View>(R.id.name).isVisible = !several
		findViewById<View>(R.id.sort).isVisible = several
	}
	/** Shows another section, which may have to be read first. */
	private fun choose(category: Category) {
		if(category == section?.category) return
		chosen = category
		order = ""
		controls()
		shelf.sort()
		look()
	}
	/** Shows all parts of a series, or everything again. */
	private fun enter(series: String?) {
		if(series != null) place = grid.onSaveInstanceState()
		this.series = series
		order = ""
		named()
		if(search.text.isEmpty()) shelf.sort() else {
			shelf.sort()
			search.setText("")
		}
		if(series != null) list.scrollToPosition(0) else place?.let(grid::onRestoreInstanceState)
	}

	private fun show(problem: IOException?) {
		if(this.problem === problem) return
		this.problem = problem
		shelf.notifyItemChanged(0)
		if(problem != null) list.scrollToPosition(0)
	}

	private fun chooseOrder() {
		// What enough files have can be used to sort them.
		val files = (series?.let(::parts) ?: files).ifEmpty { return }; val names = files.flatMap { f -> f.details.map { it.first }.distinct() }.groupingBy { it }.eachCount().filterValues { it >= files.size / 2.0 }.keys.take(30)
		val sheet = sheet(getString(R.string.order))
		for((key, text) in listOf("" to getString(if(series == null) R.string.order_library else if(album) R.string.order_album else R.string.order_series), TITLE to getString(R.string.order_title), LENGTH to getString(R.string.order_length), SIZE to getString(R.string.order_size)) +
			(if(files.count { it.date != null } >= files.size / 2.0) listOf(DATE to getString(R.string.date)) else listOf()) + names.map { DETAIL + it to it })
			sheet.row(text, checked = key == order) {
				order = key
				shelf.sort()
				// To the files, past what is above them. Not to the exact pixel: then the list would take
				// the entry above for one that has got lost, and bring it back with the next cover.
				grid.scrollToPositionWithOffset(1, -1)
			}
		sheet.show()
	}

	private fun title(f: LibraryFile) = f.title.ifEmpty { getString(if(f.sound) R.string.untitled_sound else R.string.untitled) }
	private fun artist(parts: List<LibraryFile>) = Library.artist(parts) ?: getString(R.string.various)
	private fun length(f: LibraryFile) = if(f.duration > 0) f.duration * 1000 else store.duration(f.link)

	private fun play(f: LibraryFile, picture: Bitmap?) {
		// Until there is one of the film itself
		if(picture != null && !app.posters.has(Posters.name(f.link))) app.work.execute { app.posters.keep(Posters.name(f.link), picture) }
		open(f.link, title(f), texts.said(f), LibraryLink(link.key, library?.title.orEmpty()))
	}
	private fun about(f: LibraryFile, picture: Bitmap?) {
		val sheet = sheet(title(f), listOfNotNull(texts.time(length(f)), texts.size(f.link.length)).joinToString(Texts.DOT))
		for((name, value) in texts.said(f)) sheet.with(R.layout.detail) {
			it.setPadding(dp(22), dp(4), dp(22), dp(4))
			it.findViewById<TextView>(R.id.name).text = name
			it.findViewById<TextView>(R.id.value).text = value
		}
		sheet.row(getString(if(f.sound) R.string.listen else R.string.watch), R.drawable.ic_play) { play(f, picture) }
		f.series?.takeIf { series == null && parts(it).size > 1 }?.let { sheet.row(it, R.drawable.ic_library) { enter(it) } }
		sheet.row(downloadText(f.link), R.drawable.ic_down) { downloadOrShow(f.link, title(f)) }
			.row(getString(R.string.share), R.drawable.ic_share) { share(f.link) }
			.row(getString(R.string.copy), R.drawable.ic_copy) { copy(f.link) }
		sheet.tv(Opened(f.link, title(f), link.short, f.cover))
		sheet.show()
	}

	class Holder(view: View) : RecyclerView.ViewHolder(view) {
		/** Headings have none. */
		val cover: ImageView? = view.findViewById(R.id.cover)
		/** What it is for now. */
		var link: Link? = null
		var picture: Bitmap? = null
	}

	/** First the library itself, then the files that match the search. */
	private inner class Shelf : RecyclerView.Adapter<Holder>() {
		private var all = listOf<LibraryFile>()
		private var shown = listOf<Library.Card>()
		/** How many files there are, and how many of them are shown. */
		private var found = Pair(0, 0)
		/** The colours behind everything */
		val colours = FirstCover<Bitmap> {
			if(it == null) return@FirstCover backdrop.show(Backdrop.PLAIN)
			backdrop.show(it)
			app.work.execute { app.posters.keep(Posters.name(link), it) } // for the list of what was opened before
		}
		private val threads = Executors.newFixedThreadPool(4)
		private val pictures = Pictures<Holder, Cover, Bitmap>(threads, app.main::post, app.networks, (Runtime.getRuntime().maxMemory() / 8 / 1024).toInt(), { it.byteCount / 1024 + 1 }, ::load, ::arrived)
		/** The library's own cover, if it could not be had. */
		private var missing: Link? = null

		fun sort() {
			val files = series?.let(::parts) ?: files
			all = when(order) {
				"" -> files
				LENGTH -> files.sortedByDescending(::length)
				SIZE -> files.sortedByDescending { it.link.length }
				DATE -> files.sortedWith(compareByDescending(nullsFirst()) { it.date })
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
			val files = if(words.isEmpty()) all else all.filter { it.matches(words) }
			found = Pair(all.size, files.size)
			shown = if(words.isEmpty() && order.isEmpty()) section?.let { library!!.cards(it.category, series) }.orEmpty() else files.map { Library.Card.One(it) }
			refresh()
		}
		@SuppressLint("NotifyDataSetChanged") // any number of them can come, go or move
		fun refresh() = notifyDataSetChanged()
		/** Has to be called when there may be another network. */
		fun check() = pictures.check()

		override fun getItemCount() = shown.size + 1
		override fun getItemViewType(position: Int) = if(position == 0) R.layout.library_head else if(shown[position - 1] is Library.Card.Season) R.layout.section else if(album) R.layout.song else R.layout.card
		override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(LayoutInflater.from(parent.context).inflate(type, parent, false))

		override fun onBindViewHolder(h: Holder, position: Int) {
			if(position == 0) return head(h)
			val wide = (list.width - list.paddingLeft - list.paddingRight) / grid.spanCount - dp(22)
			when(val card = shown[position - 1]) {
				is Library.Card.Season -> {
					(h.itemView as TextView).text = if(album) getString(R.string.disc, card.number) else if(card.number == 0) getString(R.string.specials) else getString(R.string.season, card.number)
					ViewCompat.setAccessibilityHeading(h.itemView, true)
				}
				is Library.Card.All -> {
					val seasons = card.parts.mapNotNull { it.season }.filter { it > 0 }.distinct().size
					if(Library.isAlbum(card.parts)) fillCard(h.itemView, null, card.series, artist(card.parts).ifEmpty { getString(R.string.album) }, resources.getQuantityString(R.plurals.tracks, card.parts.size, card.parts.size), null, album = true) { enter(card.series) }
					else fillCard(h.itemView, null, card.series, if(seasons > 1) resources.getQuantityString(R.plurals.seasons, seasons, seasons) else getString(R.string.series),
						resources.getQuantityString(R.plurals.episodes, card.parts.size, card.parts.size), null) { enter(card.series) }
					want(h, card.parts.firstNotNullOfOrNull { it.cover }, wide)
				}
				is Library.Card.One -> {
					val f = card.file; val short = f.details.map { it.second }.filter { it.length <= 40 && '\n' !in it }
					if(h.itemViewType == R.layout.song) return fillSong(h.itemView, f.episode, title(f), f.artist?.takeIf { it != Library.artist(parts(series!!)) }, texts.time(length(f)), f.link, { about(f, h.picture) }) { play(f, h.picture) }
					val about = (listOfNotNull(f.number.takeIf { f.series != null }, f.artist) + short.take(2)).take(2).joinToString(Texts.DOT).ifEmpty { texts.size(f.link.length) }
					fillCard(h.itemView, f.link, title(f), about, texts.time(length(f)), { about(f, h.picture) }) { play(f, h.picture) }
					want(h, f.cover, wide)
				}
			}
		}

		private fun head(h: Holder) {
			fun <T : View> part(id: Int): T = h.itemView.findViewById(id)
			val library = library; val section = section; val problem = problem
			part<View>(R.id.problem).isVisible = problem != null || section?.problem != null
			part<TextView>(R.id.message).fill(problem?.run { message ?: toString() }?.let { if(library == null || section?.read == false) it else getString(R.string.library_old, it) } ?: section?.problem)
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
			val series = series; val (files, matches) = found; val cover = if(series == null) library.cover else parts(series).firstNotNullOfOrNull { it.cover }
			part<TextView>(R.id.title).fill(if(!whole) null else series ?: library.title.ifEmpty { getString(R.string.library) })
			part<TextView>(R.id.details).fill(when {
				!whole -> null
				series == null -> library.details
				!album -> null
				else -> parts(series).let { all -> listOfNotNull(artist(all).ifEmpty { null }?.let { Pair(getString(R.string.artist), it) }) + Library.common(all) }
			}?.joinToString("\n") { getString(R.string.detail, it.first, it.second) })
			h.cover?.scaleType = if(album) ImageView.ScaleType.FIT_CENTER else ImageView.ScaleType.CENTER_CROP
			for(id in listOf(R.id.share, R.id.tv_send)) part<View>(id).isVisible = whole && series == null
			part<TextView>(R.id.count).text = when {
				section?.read == false -> getString(R.string.library_reading)
				library.size == 0 -> library.folders?.let { texts.size(it.bytes) } ?: getString(R.string.library_empty)
				// Not how many there are in the section: it says that itself.
				whole && series == null -> resources.getQuantityString(R.plurals.files, library.size, library.size)
				matches == 0 -> getString(R.string.nothing_found)
				matches < files -> resources.getQuantityString(R.plurals.found, files, matches, files)
				else -> resources.getQuantityString(if(series == null) R.plurals.files else if(album) R.plurals.tracks else R.plurals.episodes, files, files)
			}
			part<View>(R.id.folders).run {
				val folders = library.folders?.takeIf { whole && series == null }
				isVisible = folders != null
				if(folders != null) part<TextView>(R.id.folders_count).text = resources.getQuantityString(R.plurals.files, folders.files.coerceAtMost(Int.MAX_VALUE.toLong()).toInt(), folders.files)
				setOnClickListener { startActivity(Intent(this@LibraryActivity, FolderActivity::class.java).putExtra(LINK, link.canonical())) }
			}
			val shows = whole && series == null
			part<View>(R.id.in_files_text).isVisible = shows
			part<Switch>(R.id.in_files).run {
				isVisible = shows
				setOnCheckedChangeListener(null)
				isChecked = app.isShown(this@LibraryActivity.link)
				setOnCheckedChangeListener { _, on -> app.show(LibraryLink(this@LibraryActivity.link.key, library.title), on) }
			}
			part<View>(R.id.sections).isVisible = series == null && library.sections.size > 1
			for((id, category, name) in listOf(Triple(R.id.tv, Category.TV, R.string.tv), Triple(R.id.movies, Category.MOVIES, R.string.movies), Triple(R.id.music, Category.MUSIC, R.string.music), Triple(R.id.other, Category.OTHER, R.string.other))) part<RadioButton>(id).run {
				val there = library.sections.firstOrNull { it.category == category }
				isVisible = there != null
				isChecked = category == section?.category
				if(there != null) text = getString(R.string.section, getString(name), there.size)
				setOnClickListener { choose(category) }
			}
			part<View>(R.id.share).setOnClickListener { share(LibraryLink(link.key, library.title)) }
			part<View>(R.id.tv_send).setOnClickListener { sendToTv(Opened(LibraryLink(link.key, library.title), library.title)) }
			want(h, cover, if(wide) width else room - dp(28))
			part<View>(R.id.frame).run {
				// Room is kept for one that may still come, not for one that is lost.
				isVisible = whole && cover != null && (h.picture != null || cover.id != missing?.id)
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
			colours.arrived(h.link, picture)
			if(h.itemViewType != R.layout.library_head) return
			missing = h.link.takeIf { picture == null }
			h.itemView.findViewById<View>(R.id.frame).isVisible = picture != null && search.text.isBlank()
		}
		private fun show(h: Holder, picture: Bitmap?) {
			h.picture = picture
			h.cover?.setImageBitmap(picture)
		}
		override fun onViewRecycled(h: Holder) = pictures.forget(h)

		private fun load(cover: Cover): Bitmap? {
			val use = use ?: return null
			// A cover that does not come is no reason for a message.
			val data = try { Library.readAll(cover.link, use.pool, 1) { this@LibraryActivity.use === use } } catch(e: IOException) { return null }
			return decode(data, cover.width, cover.width * 9 / 16)
		}

		fun close() { threads.shutdownNow() }
	}

	private companion object {
		const val WIDEST = 1080
		const val TITLE = "title"
		const val LENGTH = "length"
		const val SIZE = "size"
		const val DATE = "date"
		const val DETAIL = "detail "
	}
}
