package io.github.trafgals.dmid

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
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.NntpException
import io.github.trafgals.dmid.core.Server
import java.util.Locale
import kotlin.concurrent.thread

/** The news server, and how transfers behave. */
class SettingsActivity : Screen() {
	private var resumed = false
	private var works = false // the server does, so go on to what was to be opened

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
			if(intent.getBooleanExtra(GROUP, false)) field(R.id.groups).requestFocus()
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
		findViewById<TextView>(R.id.version).text = getString(R.string.about_app, packageManager.getPackageInfo(packageName, 0).versionName)
		edgeToEdge { room, _ ->
			val (left, right) = placeBar(findViewById(R.id.bar), room, 640)
			findViewById<View>(R.id.scroll).setPadding(left, room.top + dp(78), right, room.bottom + dp(10))
		}
	}

	private fun tell(text: String?, bad: Boolean = false) = findViewById<TextView>(R.id.status).run {
		fill(text)
		setTextColor(getColor(if(bad) R.color.bad else R.color.text))
		post { requestRectangleOnScreen(Rect(0, 0, width, height + dp(18))) }
		Unit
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
				if(resumed) goOn()
			}
		}
	}

	/** To the video or library, if the viewer came here on the way to one. Not while another app is in front. */
	private fun goOn() {
		val link = intent.getStringExtra(LINK)
		if(!works || link == null) return
		startActivity(intent(Link.parseAny(link)))
		finish()
	}

	override fun onResume() {
		super.onResume()
		resumed = true
		goOn()
	}
	override fun onPause() {
		resumed = false
		super.onPause()
	}
}
