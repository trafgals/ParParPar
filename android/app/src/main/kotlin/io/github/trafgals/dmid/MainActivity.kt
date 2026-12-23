package io.github.trafgals.dmid

import android.app.Activity
import android.app.AlertDialog
import android.content.ClipboardManager
import android.content.Intent
import android.os.Bundle
import android.text.format.Formatter
import android.view.View
import android.widget.EditText
import android.widget.ListView
import android.widget.SimpleAdapter
import android.widget.TextView
import io.github.trafgals.dmid.core.Link
import io.github.trafgals.dmid.core.LinkException

/** Takes a link: typed, pasted, shared, or opened from another app. */
class MainActivity : Activity() {
	private lateinit var store: Store
	private lateinit var field: EditText

	override fun onCreate(state: Bundle?) {
		super.onCreate(state)
		store = Store(this)
		setContentView(R.layout.main)
		field = findViewById(R.id.link)
		field.setOnEditorActionListener { _, _, _ -> watch(field.text.toString()); true }
		findViewById<View>(R.id.watch).setOnClickListener { watch(field.text.toString()) }
		findViewById<View>(R.id.settings).setOnClickListener { startActivity(Intent(this, SettingsActivity::class.java)) }
		findViewById<View>(R.id.paste).setOnClickListener {
			val text = getSystemService(ClipboardManager::class.java).primaryClip?.getItemAt(0)?.coerceToText(this)?.toString()
			if(text.isNullOrBlank()) showError(getString(R.string.clipboard_empty)) else watch(text)
		}
		if(state == null) handle(intent)
	}

	override fun onNewIntent(intent: Intent) {
		super.onNewIntent(intent)
		handle(intent)
	}

	private fun handle(intent: Intent) {
		when(intent.action) {
			Intent.ACTION_VIEW -> intent.dataString?.let(::watch)
			Intent.ACTION_SEND -> intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.let { watch(it.toString()) }
		}
	}

	private fun watch(text: String) {
		val link = try {
			Link.parse(Link.find(text) ?: text)
		} catch(e: LinkException) {
			field.setText(text)
			return showError(e.message)
		}
		showError(null)
		field.setText("")
		store.opened(link)
		play(link)
	}

	private fun play(link: Link) {
		val next = if(store.server == null) SettingsActivity::class.java else PlayerActivity::class.java
		startActivity(Intent(this, next).putExtra(LINK, link.canonical()))
	}

	private fun showError(text: String?) = findViewById<TextView>(R.id.error).run {
		this.text = text
		visibility = if(text == null) View.GONE else View.VISIBLE
	}

	override fun onResume() {
		super.onResume()
		showRecent()
	}

	private fun showRecent() {
		val links = store.recent
		findViewById<View>(R.id.recent).visibility = if(links.isEmpty()) View.GONE else View.VISIBLE
		findViewById<ListView>(R.id.list).run {
			adapter = SimpleAdapter(context, links.map {
				mapOf("name" to it.title(), "size" to Formatter.formatShortFileSize(context, it.length))
			}, android.R.layout.simple_list_item_2, arrayOf("name", "size"), intArrayOf(android.R.id.text1, android.R.id.text2))
			setOnItemClickListener { _, _, i, _ -> watch(links[i].canonical()) }
			setOnItemLongClickListener { _, _, i, _ -> menu(links[i]); true }
		}
	}

	private fun Link.title() = name.ifBlank { getString(R.string.untitled) }

	private fun menu(link: Link) {
		AlertDialog.Builder(this).setTitle(link.title())
			.setItems(arrayOf(getString(R.string.share), getString(R.string.remove))) { _, i ->
				if(i == 0) startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).setType("text/plain")
					.putExtra(Intent.EXTRA_TEXT, link.canonical()), null))
				else {
					store.remove(link)
					showRecent()
				}
			}.show()
	}

	companion object { const val LINK = "link" }
}
