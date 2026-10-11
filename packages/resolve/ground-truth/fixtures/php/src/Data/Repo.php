<?php
namespace App\Data;

use App\Models\User;

class Repo {
	public function make(): User {
		$user = new User();
		$user->save();
		return $user;
	}

	public function run($thing, $method) {
		$this->make();
		local_helper();

		// A builtin: no definition exists anywhere in the tree.
		sprintf('%s', 1);

		// Untyped receiver, and two classes declare `render`. Guessing either
		// one is worse than abstaining.
		$thing->render();

		// Dynamic dispatch: not knowable without running the program.
		$thing->$method();
	}
}
