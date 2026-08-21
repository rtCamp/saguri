"""Field types, which the plan called the largest remaining defect class.

Two classes declare `save`, so every call below is ambiguous by name and by
argument count. What separates them is the type of the attribute the call is
made on.
"""

from .models import User


class Draft:
    def save(self):
        return "draft"


class Editor:
    def __init__(self):
        # States the type as plainly as an annotation would.
        self.draft = Draft()
        self.author: User = None

    def publish(self):
        return self.draft.save()

    def credit(self):
        return self.author.save()

    def store(self, thing):
        if isinstance(thing, Draft):
            # Certain here, and only here: the parameter has no type at all.
            return thing.save()
        return None
