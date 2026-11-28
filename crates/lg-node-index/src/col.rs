//! `Col<T>`: a column that is either an owned `Vec<T>` or a borrowed view into a loaded image
//! buffer (zero-parse load). A column is copied into a `Vec` on its first mutation
//! (copy-on-write): read-only users (query workers) never copy, the writer copies only the columns
//! it changes (one memcpy each).

/// Plain-old-data element types a column can hold: any bit pattern is a valid value, no padding
/// bytes are read as values, no drop glue. (Implemented for the integer arrays and `Row`.)
///
/// # Safety
/// Implementors must be `repr(C)`/primitive with no invalid bit patterns.
pub unsafe trait Pod: Copy + Default + 'static {}
unsafe impl Pod for u8 {}
unsafe impl Pod for u32 {}
unsafe impl Pod for u64 {}
unsafe impl Pod for [u8; 16] {}
unsafe impl Pod for [u32; 2] {}
unsafe impl Pod for [u32; 4] {}

pub enum Col<T: Pod> {
    Own(Vec<T>),
    /// A view of `len` elements at `ptr`, inside the index's `ImageBuf` (which outlives the view:
    /// the index drops its columns before the image, and resets both together).
    Img(*const T, usize),
}

impl<T: Pod> Default for Col<T> {
    fn default() -> Self {
        Col::Own(Vec::new())
    }
}

impl<T: Pod> Col<T> {
    #[inline(always)]
    pub fn as_slice(&self) -> &[T] {
        match self {
            Col::Own(v) => v,
            // SAFETY: an Img view is created by `from_image` over an aligned, in-bounds region of
            // the live image buffer; T is Pod so any bytes are valid values.
            Col::Img(p, n) => unsafe { core::slice::from_raw_parts(*p, *n) },
        }
    }
    #[inline(always)]
    pub fn len(&self) -> usize {
        match self {
            Col::Own(v) => v.len(),
            Col::Img(_, n) => *n,
        }
    }
    #[inline(always)]
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }
    #[inline(always)]
    pub fn get(&self, i: usize) -> T {
        self.as_slice()[i]
    }
    /// the owned vector (copies an image view first)
    #[inline]
    pub fn vec(&mut self) -> &mut Vec<T> {
        if let Col::Img(..) = self {
            let v = self.as_slice().to_vec();
            *self = Col::Own(v);
        }
        match self {
            Col::Own(v) => v,
            Col::Img(..) => unreachable!(),
        }
    }
    #[inline(always)]
    pub fn set(&mut self, i: usize, v: T) {
        self.vec()[i] = v;
    }
    #[inline(always)]
    pub fn push(&mut self, v: T) {
        self.vec().push(v)
    }
    pub fn is_image(&self) -> bool {
        matches!(self, Col::Img(..))
    }
    /// heap bytes owned by this column (an image view owns none)
    pub fn owned_bytes(&self) -> usize {
        match self {
            Col::Own(v) => v.capacity() * core::mem::size_of::<T>(),
            Col::Img(..) => 0,
        }
    }
    /// the raw bytes of the column (for the image writer)
    pub fn bytes(&self) -> &[u8] {
        let s = self.as_slice();
        // SAFETY: T is Pod (no padding is read as meaningful; Row has explicit padding fields)
        unsafe { core::slice::from_raw_parts(s.as_ptr() as *const u8, core::mem::size_of_val(s)) }
    }

    /// A view of `bytes` (which must stay alive and unmoved while the view exists).
    ///
    /// # Safety
    /// `bytes` must be aligned for T, its length a multiple of size_of::<T>(), and outlive the
    /// column (caller: the index keeps the image buffer until it drops/resets the columns).
    pub unsafe fn from_image(bytes: &[u8]) -> Option<Self> {
        let sz = core::mem::size_of::<T>();
        if bytes.len() % sz != 0 || (bytes.as_ptr() as usize) % core::mem::align_of::<T>() != 0 {
            return None;
        }
        Some(Col::Img(bytes.as_ptr() as *const T, bytes.len() / sz))
    }
}

/// An 8-aligned byte buffer: an image the index adopted (JS `lg_alloc`ed it and read the file into
/// it) or allocated natively. Freed with the same layout `lg_free` uses.
pub struct ImageBuf {
    ptr: *mut u8,
    len: usize,
}

fn layout(len: usize) -> std::alloc::Layout {
    std::alloc::Layout::from_size_align(len.max(1), 8).unwrap()
}

impl ImageBuf {
    pub fn copy_from(bytes: &[u8]) -> Self {
        // SAFETY: layout is non-zero sized; the copy stays in bounds.
        unsafe {
            let ptr = std::alloc::alloc(layout(bytes.len()));
            assert!(!ptr.is_null(), "out of memory");
            core::ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
            ImageBuf { ptr, len: bytes.len() }
        }
    }
    /// Takes ownership of a buffer from `lg_alloc(len)`.
    ///
    /// # Safety
    /// `ptr` must come from `lg_alloc(len)` (layout `len.max(1)`, align 8) and not be freed by JS.
    pub unsafe fn adopt(ptr: *mut u8, len: usize) -> Self {
        ImageBuf { ptr, len }
    }
    pub fn bytes(&self) -> &[u8] {
        // SAFETY: ptr..ptr+len is the allocation this buffer owns.
        unsafe { core::slice::from_raw_parts(self.ptr, self.len) }
    }
    pub fn len(&self) -> usize {
        self.len
    }
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }
}

impl Drop for ImageBuf {
    fn drop(&mut self) {
        // SAFETY: allocated with this layout (copy_from, or lg_alloc for adopt).
        unsafe { std::alloc::dealloc(self.ptr, layout(self.len)) }
    }
}
