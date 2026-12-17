//! Background text extraction never interprets the samples of a PDF image.
//! Keep the document structure (including image IDs) but avoid retaining a
//! second copy of every plate while decoding the text of a large book.
use std::{fs::File, io::Read};

use lopdf::{Document, LoadOptions, Object, ObjectId, Stream};

const FILTER_FROM: usize = 8 * 1024 * 1024;

pub(super) fn load(file: &mut File) -> lopdf::Result<Document> {
    // Just like lopdf::Document::load_from, read the verified handle once.
    // The original bytes stay available for xref recovery until load returns.
    let mut bytes = Vec::new();
    file.read_to_end(&mut bytes)?;
    if bytes.len() < FILTER_FROM
        || !memchr::memmem::find_iter(&bytes, b"/Image")
            .any(|i| !bytes.get(i + 6).is_some_and(u8::is_ascii_alphabetic))
    {
        return Document::load_mem(&bytes);
    }
    filtered(&bytes)
}

fn image(stream: &Stream) -> bool {
    let name = |k: &[u8]| stream.dict.get(k).and_then(Object::as_name).ok();
    name(b"Type") == Some(b"XObject") && name(b"Subtype") == Some(b"Image")
}

fn retain_text(id: ObjectId, object: &mut Object) -> Option<(ObjectId, Object)> {
    if let Object::Stream(stream) = object {
        if image(stream) {
            // Also update /Length. An empty indirect stream with its old
            // length would be filled in a second pass by the reader.
            stream.set_content(Vec::new());
        }
        // lopdf 0.48 keeps ordinary objects in place and checks only is_some.
        // A stream is always indirect, never an ObjStm member. Do not clone
        // its payload to return a value the reader immediately discards.
        return Some((id, Object::Null));
    }
    // Compressed objects, unlike streams, are taken from the return value.
    Some((id, object.clone()))
}

fn filtered(bytes: &[u8]) -> lopdf::Result<Document> {
    let doc = Document::load_mem_with_options(bytes, LoadOptions::with_filter(retain_text))?;
    if doc.is_encrypted() {
        return Ok(doc);
    }
    // The unfiltered reader can reconstruct a broken page tree after the
    // first load. Keep that recovery path and handle malformed PDFs which
    // reuse an image as a text stream. Decide before the first page event.
    let root = doc
        .catalog()
        .and_then(|catalog| catalog.get(b"Pages"))
        .and_then(Object::as_reference)
        .and_then(|id| doc.get_dictionary(id))
        .and_then(|pages| pages.get_deref(b"Kids", &doc))
        .and_then(Object::as_array);
    if root.is_err() || aliases_text(&doc) {
        drop(doc);
        return Document::load_mem(bytes);
    }
    Ok(doc)
}

fn aliases_text(doc: &Document) -> bool {
    let is_image = |value: &Object| {
        doc.dereference(value)
            .and_then(|(_, object)| object.as_stream())
            .is_ok_and(image)
    };
    for page_id in doc.page_iter() {
        let Ok(page) = doc.get_dictionary(page_id) else {
            return true;
        };
        if let Ok(contents) = page.get_deref(b"Contents", doc) {
            if match contents {
                Object::Array(items) => items.iter().any(is_image),
                item => is_image(item),
            } {
                return true;
            }
        }
        if let Ok(fonts) = doc.get_page_fonts(page_id) {
            for font in fonts.values() {
                if [b"ToUnicode".as_slice(), b"Encoding"]
                    .into_iter()
                    .any(|k| font.get(k).is_ok_and(is_image))
                {
                    return true;
                }
            }
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::{dictionary, xref::XrefType};

    struct Sample {
        data: Vec<u8>,
        image: ObjectId,
        form: ObjectId,
        catalog: ObjectId,
    }

    // Exercise ordinary indirect objects and compressed object dictionaries.
    fn sample(modern: bool, alias: Option<&[u8]>) -> Sample {
        let mut doc = Document::with_version("1.7");
        let pages = doc.new_object_id();
        let image = doc.add_object(Stream::new(
            dictionary! {
                "Type"=>"XObject", "Subtype"=>"Image", "Width"=>128, "Height"=>128,
                "BitsPerComponent"=>8, "ColorSpace"=>"DeviceGray",
            },
            vec![42; 16384],
        ));
        let form = doc.add_object(Stream::new(
            dictionary! {"Type"=>"XObject", "Subtype"=>"Form"},
            b"BT (form) Tj ET".to_vec(),
        ));
        let body = doc.add_object(Stream::new(
            dictionary! {},
            b"BT /F1 12 Tf (keep) Tj ET /Plate Do".to_vec(),
        ));
        let mut font = dictionary! {"Type"=>"Font","Subtype"=>"Type1","BaseFont"=>"Helvetica"};
        let mut content: Object = body.into();
        if let Some(key) = alias {
            match key {
                b"Contents" => content = image.into(),
                b"Array" => {
                    content = doc
                        .add_object(Object::Array(vec![body.into(), image.into()]))
                        .into()
                }
                key => font.set(key, image),
            }
        }
        let page = doc.add_object(dictionary! {
            "Type"=>"Page", "Parent"=>pages,"Contents"=>content,
            "MediaBox"=>vec![0.into(),0.into(),300.into(),500.into()],
            "Resources"=>dictionary!{
                "Font"=>dictionary!{"F1"=>font},
                "XObject"=>dictionary!{"Plate"=>image,"Form1"=>form}
            }
        });
        doc.objects.insert(
            pages,
            dictionary! {"Type"=>"Pages","Kids"=>vec![page.into()],"Count"=>1}.into(),
        );
        let catalog = doc.add_object(dictionary! {"Type"=>"Catalog","Pages"=>pages});
        doc.trailer.set("Root", catalog);
        let mut data = Vec::new();
        if modern {
            doc.save_modern(&mut data).unwrap();
            assert!(memchr::memmem::find(&data, b"/ObjStm").is_some());
        } else {
            doc.reference_table.cross_reference_type = XrefType::CrossReferenceTable;
            doc.save_to(&mut data).unwrap();
        }
        Sample {
            data,
            image,
            form,
            catalog,
        }
    }

    fn stream(doc: &Document, id: ObjectId) -> &Stream {
        doc.get_object(id).unwrap().as_stream().unwrap()
    }

    #[test]
    fn plate_pixels_drop_while_text_form_and_indirect_identity_survive() {
        for modern in [false, true] {
            let s = sample(modern, None);
            let reference = Document::load_mem(&s.data).unwrap();
            let d = filtered(&s.data).unwrap();
            let img = stream(&d, s.image);
            assert!(image(img));
            assert_eq!(stream(&reference, s.image).content.len(), 16384);
            assert_eq!(img.content.capacity(), 0);
            assert_eq!(img.dict.get(b"Length").unwrap().as_i64().unwrap(), 0);
            assert_eq!(stream(&d, s.form).content, b"BT (form) Tj ET");
            assert_eq!(d.get_pages(), reference.get_pages());
            let page = d.get_pages()[&1];
            let text = d.get_page_content(page);
            assert!(memchr::memmem::find(&text, b"(keep) Tj").is_some());
            assert_eq!(text, reference.get_page_content(page));
            assert_eq!(d.get_page_fonts(page).unwrap().len(), 1);
        }
    }

    #[test]
    fn image_reused_for_text_or_encoding_is_loaded_intact_before_publication() {
        for key in [b"Contents".as_slice(), b"Array", b"ToUnicode", b"Encoding"] {
            let s = sample(false, Some(key));
            let d = filtered(&s.data).unwrap();
            assert_eq!(stream(&d, s.image).content, vec![42; 16384]);
        }
    }

    #[test]
    fn unreadable_xref_root_keeps_the_unfiltered_reconstruction_path() {
        let mut s = sample(false, None);
        let start = memchr::memmem::find(&s.data, b"\nxref\n").unwrap();
        let id = s.catalog.0 as usize;
        let nums: Vec<usize> = s.data[start + 1..]
            .iter()
            .enumerate()
            .filter_map(|(i, b)| (*b == b'\n').then_some(start + i + 2))
            .take(id + 2)
            .collect();
        let entry = nums[id + 1];
        assert!(s.data[entry..entry + 10].iter().all(u8::is_ascii_digit));
        s.data[entry..entry + 10].copy_from_slice(b"0000000001");
        let broken =
            Document::load_mem_with_options(&s.data, LoadOptions::with_filter(retain_text))
                .unwrap();
        assert!(broken.get_pages().is_empty());
        let original = Document::load_mem(&s.data).unwrap();
        assert_eq!(original.get_pages().len(), 1);
        let d = filtered(&s.data).unwrap();
        assert_eq!(d.get_pages(), original.get_pages());
        assert_eq!(stream(&d, s.image).content.len(), 16384);
    }

    #[test]
    fn text_loader_keeps_password_errors_cjk_fonts_and_scanned_pages() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../fixtures/pdf");
        for name in [
            "cjk-zh-ucs2.pdf",
            "cjk-ja-ucs2.pdf",
            "cjk-ko-ucs2.pdf",
            "linearized.pdf",
            "scanned-jpeg.pdf",
            "encrypted-rc4-empty-user-password.pdf",
            "encrypted-rc4-user-password.pdf",
        ] {
            let data = std::fs::read(path.join(name)).unwrap();
            let got = filtered(&data);
            match Document::load_mem(&data) {
                Ok(reference) => {
                    let got = got.unwrap();
                    assert_eq!(got.is_encrypted(), reference.is_encrypted());
                    assert_eq!(got.was_encrypted(), reference.was_encrypted());
                    if !got.is_encrypted() {
                        assert_eq!(got.get_pages(), reference.get_pages());
                        assert_eq!(
                            got.extract_text(&[1]).unwrap(),
                            reference.extract_text(&[1]).unwrap()
                        );
                    }
                }
                Err(e) => assert_eq!(e.to_string(), got.unwrap_err().to_string()),
            }
        }
    }
}
