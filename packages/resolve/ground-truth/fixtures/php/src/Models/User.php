<?php
namespace App\Models;

class User {
	public function save() {
		$this->touch();
	}

	public function touch() {}

	/** Deliberately shares a name with Widget::render, to create ambiguity. */
	public function render() {}
}
