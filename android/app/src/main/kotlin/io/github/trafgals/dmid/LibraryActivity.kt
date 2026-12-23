package io.github.trafgals.dmid

import android.annotation.SuppressLint
import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.res.Configuration
import android.graphics.Bitmap
import android.os.Bundle
import android.os.SystemClock
import android.text.Editable
import android.text.TextWatcher
import android.text.format.DateUtils
import android.text.format.Formatter
import android.util.LruCache
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.InputMethodManager
import android.widget.EditText
import android.widget.ImageView
import android.widget.TextView
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView
import io.github.trafgals.dmid.core.Library
import io.github.trafgals.dmid.core.LibraryFile
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Pictures
import io.github.trafgals.dmid.core.Pool
import java.io.IOException
import java.util.concurrent.CancellationException
import java.util.concurrent.Executors
import java.util.concurrent.RejectedExecutionException
import kotlin.concurrent.thread

/** Shows what is in a library, and plays what the viewer picks. */
class LibraryActivity : Activity() {
	private lateinit var store: Store
	private lateinit var link: LibraryLink
	private lateinit var search: EditText
	private lateinit var grid: RecyclerView
	// Other threads look at it to see whether their work is still needed.
	@Volatile private var pool: Pool? = null
	private var library: Library? = null
	private var lookedAt = 0L
	private val files = Files()

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		store = Store(this)
		link = Link.parseAny(intent.getStringExtra(MainActivity.LINK)!!) as LibraryLink
		setContentView(R.layout.library)
		search = findViewById(R.id.search)
		search.addTextChangedListener(object : TextWatcher {
			override fun beforeTextChanged(s: CharSequence, start: Int, count: Int, after: Int) {}
			override fun onTextChanged(s: CharSequence, start: Int, before: Int, count: Int) {}
			override fun afterTextChanged(s: Editable) {
				files.fill()
				grid.scrollToPosition(0)
			}
		})
		search.setOnEditorActionListener { _, _, _ ->
			getSystemService(InputMethodManager::class.java).hideSoftInputFromWindow(search.windowToken, 0)
			grid.requestFocus()
			true
		}
		grid = findViewById(R.id.files)
		grid.itemAnimator = null
		grid.layoutManager = GridLayoutManager(this, columns()).apply {
			spanSizeLookup = object : GridLayoutManager.SpanSizeLookup() {
				override fun getSpanSize(position: Int) = if(position == 0) spanCount else 1
			}
		}
		grid.adapter = files
		findViewById<View>(R.id.action).setOnClickListener { look() }
		findViewById<View>(R.id.server).setOnClickListener {
			startActivity(Intent(this, SettingsActivity::class.java).putExtra(MainActivity.LINK, link.canonical()))
			finish()
		}
	}

	private fun columns() = maxOf(2, resources.configuration.screenWidthDp / 190)

	override fun onConfigurationChanged(now: Configuration) {
		super.onConfigurationChanged(now)
		(grid.layoutManager as GridLayoutManager).spanCount = columns()
		files.fill() // the covers have another size
	}

	override fun onStart() {
		super.onStart()
		pool = Pool(store.server ?: return finish())
		files.fill() // covers that were not there yet
		if(library == null || SystemClock.elapsedRealtime() - lookedAt > 60000) look()
	}

	/** Reads the list, or finds out whether there is a newer one. */
	private fun look() {
		val pool = pool ?: return; val current = library
		findViewById<View>(R.id.problem).visibility = View.GONE
		findViewById<View>(R.id.looking).visibility = if(current == null) View.VISIBLE else View.GONE
		thread {
			var problem: IOException? = null
			val found = try { Library.fetch(link, pool, store.revision(link), current) { this.pool === pool } } catch(e: IOException) { problem = e; null }
			runOnUiThread {
				if(this.pool !== pool) return@runOnUiThread
				findViewById<View>(R.id.looking).visibility = View.GONE
				if(found == null) return@runOnUiThread showProblem(problem!!)
				lookedAt = SystemClock.elapsedRealtime()
				if(found === current) return@runOnUiThread
				library = found
				store.setRevision(link, found.revision)
				store.setTitle(link, found.title)
				search.visibility = if(found.files.size > 1) View.VISIBLE else View.GONE
				files.fill()
			}
		}
	}

	private fun showProblem(e: IOException) {
		val text = e.message ?: e.toString()
		findViewById<View>(R.id.problem).visibility = View.VISIBLE
		findViewById<TextView>(R.id.message).text = if(library == null) text else getString(R.string.library_old, text)
		findViewById<View>(R.id.server).visibility = if(e is NntpException) View.VISIBLE else View.GONE
	}

	override fun onStop() {
		super.onStop()
		val pool = pool ?: return
		this.pool = null
		thread { pool.close() } // sends something, which is not allowed here
	}

	override fun onDestroy() {
		super.onDestroy()
		files.close()
	}

	private fun title(f: LibraryFile) = f.title.ifEmpty { getString(R.string.untitled) }
	private fun lines(details: List<Pair<String, String>>) = details.joinToString("\n") { getString(R.string.detail, it.first, it.second) }

	private fun play(f: LibraryFile) {
		store.opened(f.link, title(f))
		startActivity(MainActivity.screen(this, f.link))
	}

	private fun about(f: LibraryFile) {
		val size = Formatter.formatShortFileSize(this, f.link.length)
		val facts = if(f.duration > 0) DateUtils.formatElapsedTime(f.duration) + ", " + size else size
		AlertDialog.Builder(this).setTitle(title(f)).setMessage((lines(f.details) + "\n\n" + facts).trim())
			.setPositiveButton(R.string.watch) { _, _ -> play(f) }
			.setNeutralButton(R.string.share) { _, _ -> MainActivity.share(this, f.link) }
			.setNegativeButton(R.string.close, null).show()
	}

	class Holder(view: View) : RecyclerView.ViewHolder(view) {
		val cover: ImageView = view.findViewById(R.id.cover)
		val title: TextView = view.findViewById(R.id.title)
		val details: TextView = view.findViewById(R.id.details)
		val about: View = view.findViewById(R.id.about)
	}

	/** First the library itself, then the files that match the search. */
	private inner class Files : RecyclerView.Adapter<Holder>() {
		private var shown = listOf<LibraryFile>()
		private val threads = Executors.newFixedThreadPool(4)
		private val known = object : LruCache<String, Bitmap>((Runtime.getRuntime().maxMemory() / 8 / 1024).toInt()) {
			override fun sizeOf(key: String, b: Bitmap) = b.byteCount / 1024 + 1
		}
		// By their number here, because a list can change while they load.
		private val covers = ArrayList<Link>()
		private val pictures = Pictures<Holder, Bitmap>(threads, { runOnUiThread(it) }, ::load) { n, b, h ->
			known.put(cover(n).id, b)
			h?.cover?.setImageBitmap(b)
		}
		private fun cover(n: Int) = synchronized(covers) { covers[n] }

		@SuppressLint("NotifyDataSetChanged") // any number of them can come, go or move
		fun fill() {
			val words = search.text.toString().lowercase().split(Regex("\\s+")).filter { it.isNotEmpty() }
			shown = library?.files?.filter { it.matches(words) } ?: listOf()
			notifyDataSetChanged()
		}

		override fun getItemCount() = if(library == null) 0 else shown.size + 1
		override fun getItemViewType(position: Int) = if(position == 0) R.layout.library_head else R.layout.library_file
		override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(layoutInflater.inflate(type, parent, false))

		override fun onBindViewHolder(h: Holder, position: Int) {
			val library = library ?: return
			if(position == 0) return bindHead(h, library)
			val f = shown[position - 1]
			h.title.text = title(f)
			h.details.text = f.details.map { it.second }.filter { it.length <= 40 }.take(2).joinToString(" \u00b7 ").ifEmpty { Formatter.formatShortFileSize(h.details.context, f.link.length) }
			h.itemView.findViewById<TextView>(R.id.time).run {
				visibility = if(f.duration > 0) View.VISIBLE else View.GONE
				text = DateUtils.formatElapsedTime(f.duration)
			}
			h.itemView.findViewById<View>(R.id.frame).run { layoutParams = layoutParams.apply { height = width() * 9 / 16 } }
			h.about.contentDescription = getString(R.string.about, title(f))
			h.about.setOnClickListener { about(f) }
			h.itemView.setOnClickListener { play(f) }
			h.itemView.setOnLongClickListener { about(f); true }
			show(h, f.cover)
		}

		private fun bindHead(h: Holder, library: Library) {
			h.title.text = library.title.ifEmpty { getString(R.string.library) }
			h.details.text = lines(library.details)
			h.details.visibility = if(library.details.isEmpty()) View.GONE else View.VISIBLE
			h.itemView.findViewById<TextView>(R.id.count).text = when {
				library.files.isEmpty() -> getString(R.string.library_empty)
				shown.isEmpty() -> getString(R.string.nothing_found)
				shown.size < library.files.size -> resources.getQuantityString(R.plurals.found, library.files.size, shown.size, library.files.size)
				else -> resources.getQuantityString(R.plurals.files, shown.size, shown.size)
			}
			h.about.setOnClickListener { MainActivity.share(this@LibraryActivity, LibraryLink(link.key, library.title)) }
			h.cover.visibility = if(library.cover == null) View.GONE else View.VISIBLE
			show(h, library.cover)
		}

		private fun width() = resources.displayMetrics.widthPixels / columns()

		private fun show(h: Holder, cover: Link?) {
			val b = cover?.let { known[it.id] }
			h.cover.setImageBitmap(b)
			if(b != null || cover == null) return pictures.forget(h)
			val n = synchronized(covers) { covers.indexOfFirst { it === cover }.takeIf { it >= 0 } ?: covers.size.also { covers.add(cover) } }
			try { pictures.want(h, n) } catch(e: RejectedExecutionException) { /* closed */ }
		}

		override fun onViewRecycled(h: Holder) = pictures.forget(h)

		private fun load(n: Int): Bitmap? {
			val pool = pool ?: return null
			// A cover that does not come is no reason for a message.
			val data = try { Library.readAll(cover(n), pool, 1) { this@LibraryActivity.pool === pool } } catch(e: IOException) { return null } catch(e: CancellationException) { return null }
			return decode(data, width(), width() * 9 / 16)
		}

		fun close() { threads.shutdownNow() }
	}
}
