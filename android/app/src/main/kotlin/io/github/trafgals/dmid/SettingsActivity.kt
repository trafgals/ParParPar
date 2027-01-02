package io.github.trafgals.dmid

import android.app.Activity
import android.content.Intent
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.RadioGroup
import android.widget.Switch
import android.widget.TextView
import androidx.core.view.isVisible
import io.github.trafgals.dmid.core.LibraryLink
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Server
import io.github.trafgals.dmid.core.SyncLink
import java.io.IOException
import java.util.Locale
import java.util.concurrent.CancellationException
import kotlin.concurrent.thread

/** The news server, how transfers behave, the user's other devices, and new versions of the app. */
class SettingsActivity : Screen() {
	private var resumed = false
	private var works = false // the server does, so go on to what was to be opened
	private var wish: SyncLink? = null // to connect with, as soon as there is a server

	private fun field(id: Int): EditText = findViewById(id)
	private fun text(id: Int): String = field(id).text.toString()
	private fun number(id: Int, n: Int) = field(id).setText(String.format(Locale.ROOT, "%d", n))

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		setContentView(R.layout.settings)
		setTitle(R.string.settings)
		findViewById<View>(R.id.back).setOnClickListener { finish() }
		val tls = findViewById<Switch>(R.id.tls)
		if(state == null) {
			val s = store.server
			field(R.id.host).setText(s?.host)
			number(R.id.port, s?.port ?: 563)
			field(R.id.user).setText(s?.user)
			field(R.id.pass).setText(s?.pass)
			number(R.id.connections, s?.connections ?: Store.DEFAULT_CONNECTIONS)
			field(R.id.groups).setText(store.groups)
			tls.isChecked = s?.tls ?: true
			field(R.id.news_from).setText(app.news.source)
			if(intent.getBooleanExtra(GROUP, false)) field(R.id.groups).requestFocus()
			if(intent.getBooleanExtra(DEVICES, false)) reveal(findViewById(R.id.devices))
			if(intent.getBooleanExtra(NEWS, false)) reveal(findViewById(R.id.news))
			intent.getStringExtra(SYNC)?.let { link -> findViewById<View>(R.id.scroll).post { meet(link, true) } }
		}
		tls.setOnClickListener {
			val (usual, other) = if(tls.isChecked) Pair(563, 119) else Pair(119, 563)
			if(text(R.id.port).toIntOrNull() == other) number(R.id.port, usual)
		}
		findViewById<Button>(R.id.save).setOnClickListener { save(tls.isChecked) }
		field(R.id.groups).onEnter { findViewById<View>(R.id.save).performClick() } // it is the last one

		// These need no button.
		findViewById<Switch>(R.id.mobile).run {
			isChecked = store.mobile
			setOnCheckedChangeListener { _, on ->
				store.mobile = on
				app.changed()
			}
		}
		// Older phones only let an app save files where their user says.
		val free = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
		findViewById<Switch>(R.id.ask).run {
			isVisible = free
			isChecked = store.ask
			setOnCheckedChangeListener { _, on -> store.ask = on }
		}
		findViewById<TextView>(R.id.ask_text).fill(if(free) getString(R.string.ask_text, getString(R.string.app_name)) else null)
		val often = mapOf(7 to R.id.every_7, 14 to R.id.every_14, 30 to R.id.every_30, 0 to R.id.every_0)
		val meaning = findViewById<TextView>(R.id.every_text)
		findViewById<RadioGroup>(R.id.every).run {
			fun tell() = meaning.setText(if(store.every > 0) R.string.every_text else R.string.every_never)
			check(often.getValue(store.every))
			tell()
			setOnCheckedChangeListener { _, id ->
				store.every = often.entries.first { it.value == id }.key
				tell()
				app.changed()
			}
		}
		findViewById<View>(R.id.connect).setOnClickListener { connect() }
		findViewById<View>(R.id.scan).setOnClickListener {
			@Suppress("DEPRECATION") // see pick
			if(ready(false)) startActivityForResult(Intent(this, ScanActivity::class.java), SCAN)
		}
		findViewById<View>(R.id.join).setOnClickListener { if(ready(false)) enterLink() }
		findViewById<View>(R.id.leave).setOnClickListener {
			sheet(getString(R.string.leave_title), getString(R.string.leave_text)).button(getString(R.string.cancel)).button(getString(R.string.leave), true) { app.keeper.connect(null) }.show()
		}
		field(R.id.news_from).onEnter { findViewById<View>(R.id.news_look).performClick() }
		findViewById<View>(R.id.news_look).setOnClickListener {
			field(R.id.news_from).hideKeyboard()
			if(!takeSource()) showNews(getString(R.string.news_wrong)) else if(store.server == null) showNews(getString(R.string.connect_server)) else app.news.look(true)
		}
		findViewById<View>(R.id.install).setOnClickListener { app.news.install() }
		changed()
		findViewById<TextView>(R.id.version).text = getString(R.string.about_app, packageManager.getPackageInfo(packageName, 0).versionName)
		edgeToEdge { room, _ ->
			val (left, right) = placeBar(findViewById(R.id.bar), room, 640)
			findViewById<View>(R.id.scroll).setPadding(left, room.top + dp(78), right, room.bottom + dp(10))
		}
	}

	private fun tell(text: String?, bad: Boolean = false) = findViewById<TextView>(R.id.status).run {
		fill(text)
		setTextColor(getColor(if(bad) R.color.bad else R.color.text))
		reveal(this)
	}
	private fun reveal(view: View) { view.post { view.requestRectangleOnScreen(Rect(0, 0, view.width, view.height + dp(18))) } }

	override fun changed() {
		showDevices(null)
		showNews(null)
	}

	// --- The user's other devices ---

	/** [problem]: what keeps somebody from what they wanted to do. */
	private fun showDevices(problem: String?) {
		val keeper = app.keeper; val there = keeper.diary.link != null; val wrong = problem ?: keeper.problem?.takeIf { there }?.let { getString(R.string.devices_problem, it) }
		findViewById<TextView>(R.id.devices_state).run {
			text = wrong ?: getString(if(there) R.string.devices_connected else R.string.devices_alone)
			setTextColor(getColor(if(wrong != null) R.color.bad else R.color.text))
		}
		findViewById<View>(R.id.leave).isVisible = there
	}
	/** Whether there is all that is needed for it. If not, this says what is missing. [group]: a newsgroup is needed as well. */
	private fun ready(group: Boolean): Boolean {
		val missing = if(store.server == null) R.string.connect_server else if(group && Store.groups(store.groups).isNullOrEmpty()) R.string.connect_group else return true
		showDevices(getString(missing))
		return false
	}

	/** Shows the link for another device, until that has answered. */
	private fun connect() {
		val keeper = app.keeper
		if(!ready(keeper.diary.link == null)) return
		if(keeper.diary.link == null) keeper.connect(SyncLink.create(Store.groups(store.groups)!!.take(SyncLink.MAX_GROUPS)))
		val link = keeper.diary.invitation!!.canonical(); val before = keeper.heard
		val sheet = sheet(getString(R.string.connect), getString(R.string.connect_text))
		sheet.with(R.layout.code) { view ->
			view.findViewById<CodeView>(R.id.code).text = link
			view.findViewById<View>(R.id.copy).setOnClickListener { copySecret(link) }
			val state = view.findViewById<TextView>(R.id.waiting)
			fun look(): Unit = thread {
				// The first time this posts what the other one is going to find.
				val problem = try { keeper.sync { sheet.isShowing }; null } catch(e: IOException) { e.message ?: e.toString() } catch(e: CancellationException) { return@thread }
				runOnUiThread {
					if(!sheet.isShowing) return@runOnUiThread
					val heard = keeper.heard != before
					state.text = if(heard) getString(R.string.connect_heard) else problem ?: getString(R.string.connect_waiting)
					state.setTextColor(getColor(if(!heard && problem != null) R.color.bad else if(heard) R.color.accent else R.color.quiet))
					if(!heard) view.postDelayed(::look, 5000)
				}
			}.let {}
			view.post(::look)
		}.button(getString(R.string.close)).show()
	}

	private fun enterLink() {
		lateinit var field: EditText
		val sheet = sheet(getString(R.string.join), getString(R.string.join_text)).with(R.layout.line) { field = it as EditText }
		field.onEnter {
			sheet.dismiss()
			meet(field.text.toString(), false)
		}
		sheet.button(getString(R.string.cancel)).button(getString(R.string.join_do), true) { meet(field.text.toString(), false) }.show()
	}
	/** Connects with the device that a link is from. [ask]: somebody has only opened it, and may not know what it does. */
	private fun meet(text: String, ask: Boolean) {
		val link = try { SyncLink.parse(Link.find(text) ?: text) } catch(e: LinkException) {
			showDevices(e.message)
			return reveal(findViewById(R.id.devices))
		}
		wish = link.takeIf { store.server == null }
		if(ask && wish == null) return sheet(getString(R.string.join_sure), getString(R.string.join_sure_text)).button(getString(R.string.cancel)).button(getString(R.string.join_do), true) { meet(text, false) }.show()
		reveal(findViewById(R.id.devices))
		if(!ready(false)) return
		val state = findViewById<TextView>(R.id.devices_state)
		state.setText(R.string.join_going)
		state.setTextColor(getColor(R.color.text))
		thread {
			val problem = try { app.keeper.meet(link); null } catch(e: IOException) { e.message ?: e.toString() }
			app.main.post { if(!isDestroyed) if(problem != null) showDevices(problem) else {
				showDevices(null)
				say(getString(R.string.join_done))
			} }
		}
	}

	@Deprecated("Deprecated in Java")
	override fun onActivityResult(code: Int, result: Int, data: Intent?) {
		@Suppress("DEPRECATION")
		super.onActivityResult(code, result, data)
		if(code == SCAN && result == Activity.RESULT_OK) data?.getStringExtra(SYNC)?.let { meet(it, false) }
	}

	// --- New versions ---

	/** Takes over what is entered there. False if it is not the link of a library. */
	private fun takeSource(): Boolean {
		val text = text(R.id.news_from).trim()
		if(text != app.news.source) app.news.source = if(text.isEmpty()) "" else try { (find(text) as? LibraryLink)?.canonical() } catch(e: LinkException) { null } ?: return false
		return true
	}
	private fun showNews(problem: String?) {
		val news = app.news; val found = news.found; val share = news.share; val wrong = problem ?: news.problem
		findViewById<TextView>(R.id.news_state).run {
			fill(wrong ?: if(found != null) (listOf(getString(R.string.news_there, found.version)) + found.details.map { it.second }).joinToString("\n")
				else if(news.looking) getString(R.string.news_looking) else if(news.asked) getString(R.string.news_none) else null)
			setTextColor(getColor(if(wrong != null) R.color.bad else R.color.text))
		}
		findViewById<Button>(R.id.install).run {
			isVisible = found != null
			isEnabled = share == null
			text = if(share != null) getString(R.string.download_at, (share * 100).toInt()) else found?.let { getString(R.string.news_install, it.version, texts.size(it.link.length)) }
		}
		findViewById<View>(R.id.news_look).isEnabled = !news.looking && share == null
	}

	private fun save(tls: Boolean) {
		field(R.id.groups).hideKeyboard()
		val server = try {
			Server(text(R.id.host).trim(), text(R.id.port).toIntOrNull() ?: 0, tls, text(R.id.user).trim(), text(R.id.pass), text(R.id.connections).toIntOrNull() ?: 0)
		} catch(e: IllegalArgumentException) { return tell(e.message, true) }
		val groups = text(R.id.groups).trim()
		if(Store.groups(groups) == null) return tell(getString(R.string.groups_wrong), true)
		store.save(server)
		store.groups = groups
		app.serverChanged()
		val button = findViewById<Button>(R.id.save)
		button.isEnabled = false
		tell(getString(R.string.testing))
		// Together with everyone else, because the account may not allow one more connection. This goes first.
		val use = app.line.take()!!
		thread {
			val problem = use.use { try { it.pool.check(); null } catch(e: NntpException) { e.message } }
			runOnUiThread {
				if(isDestroyed) return@runOnUiThread
				button.isEnabled = true
				if(problem == null) tell(listOfNotNull(getString(R.string.works), getString(R.string.first_group).takeIf { groups.isEmpty() }).joinToString(" "))
				else tell(getString(R.string.saved_but, problem), true)
				works = problem == null
				wish?.takeIf { works }?.let { meet(it.canonical(), true) }
				if(resumed) goOn()
			}
		}
	}

	/** To the video or library, if the viewer came here on the way to one. Not while another app is in front. */
	private fun goOn() {
		val link = intent.getStringExtra(LINK)
		if(!works || link == null) return
		startActivity(intent(Link.recall(link)))
		finish()
	}

	override fun onResume() {
		super.onResume()
		resumed = true
		goOn()
	}
	override fun onPause() {
		resumed = false
		takeSource()
		super.onPause()
	}

	private companion object {
		const val SCAN = 11
	}
}
