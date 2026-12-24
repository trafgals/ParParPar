package io.github.trafgals.dmid

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import androidx.recyclerview.widget.DiffUtil
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.RecyclerView

/**
 * An entry of a list. [key] says which one it is, and [state] what it looks like: it is only filled again when that
 * is another one. [wide]: it takes up a whole line.
 */
class Item(val layout: Int, val key: Any, val state: Any?, val wide: Boolean, val fill: (View) -> Unit)

/** A list with entries of different kinds. */
class Items(view: RecyclerView) : RecyclerView.Adapter<Items.Holder>() {
	class Holder(view: View) : RecyclerView.ViewHolder(view)

	private val grid = GridLayoutManager(view.context, 1)
	var columns: Int
		get() = grid.spanCount
		set(n) { grid.spanCount = n }
	var all: List<Item> = listOf()
		set(new) {
			val old = field
			if(old.size == new.size && old.indices.all { old[it].key == new[it].key && old[it].state == new[it].state && old[it].layout == new[it].layout }) return
			field = new
			DiffUtil.calculateDiff(object : DiffUtil.Callback() {
				override fun getOldListSize() = old.size
				override fun getNewListSize() = new.size
				override fun areItemsTheSame(a: Int, b: Int) = old[a].key == new[b].key && old[a].layout == new[b].layout
				override fun areContentsTheSame(a: Int, b: Int) = old[a].state == new[b].state
				// Filling the same view again keeps what is typed into it, and a finger on it.
				override fun getChangePayload(a: Int, b: Int) = this
			}).dispatchUpdatesTo(this)
		}

	init {
		grid.spanSizeLookup = object : GridLayoutManager.SpanSizeLookup() {
			override fun getSpanSize(position: Int) = if(all[position].wide) grid.spanCount else 1
		}
		view.layoutManager = grid
		view.adapter = this
	}

	override fun getItemCount() = all.size
	override fun getItemViewType(position: Int) = all[position].layout
	override fun onCreateViewHolder(parent: ViewGroup, type: Int) = Holder(LayoutInflater.from(parent.context).inflate(type, parent, false))
	override fun onBindViewHolder(h: Holder, position: Int) = all[position].fill(h.itemView)
}
