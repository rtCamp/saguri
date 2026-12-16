from .helpers import slug as alias
from .reader import PyReader
from .factory import py_make
import math
def py_alias():
    return alias() # case:py_alias
def py_typed(reader: PyReader):
    return reader.read() # case:py_typed
def py_returns():
    return py_make().read() # case:py_returns
def py_unknown(reader):
    return reader.read() # case:py_unknown
def py_builtin():
    return len([1]) # case:py_builtin
def py_runtime():
    return math.floor(1.2) # case:py_runtime
def py_missing_import():
    return library_only() # case:py_missing_import
def py_missing_type():
    return PyHidden() # case:py_missing_type
def py_missing_static():
    return PyHidden.ping() # case:py_missing_static
