<?php
namespace App\Models;

class Admin extends User {
	public function promote() {
		// Inherited from User, not declared here: the 0.88 rung.
		$this->touch();
	}
}
