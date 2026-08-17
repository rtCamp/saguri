from .models import User


def make():
    user = User()
    user.save()
    return user


def summarize(rows):
    # A builtin: no definition exists anywhere in the tree.
    return len(rows)
