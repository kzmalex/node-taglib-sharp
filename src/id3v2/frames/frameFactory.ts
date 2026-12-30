import AttachmentFrame from "./attachmentFrame";
import CommentsFrame from "./commentsFrame";
import MusicCdIdentifierFrame from "./musicCdIdentifierFrame";
import PlayCountFrame from "./playCountFrame";
import PopularimeterFrame from "./popularimeterFrame";
import PrivateFrame from "./privateFrame";
import TermsOfUseFrame from "./termsOfUseFrame";
import UniqueFileIdentifierFrame from "./uniqueFileIdentifierFrame";
import UnknownFrame from "./unknownFrame";
import UnsynchronizedLyricsFrame from "./unsynchronizedLyricsFrame";
import {ByteVector} from "../../byteVector";
import {CorruptFileError, NotImplementedError} from "../../errors";
import {EventTimeCodeFrame} from "./eventTimeCodeFrame";
import {File} from "../../file";
import {Frame} from "./frame";
import {Id3v2FrameFlags, Id3v2FrameHeader} from "./frameHeader";
import {FrameIdentifiers} from "../frameIdentifiers";
import {RelativeVolumeFrame} from "./relativeVolumeFrame";
import {SynchronizedLyricsFrame} from "./synchronizedLyricsFrame";
import {TextInformationFrame, UserTextInformationFrame} from "./textInformationFrame";
import {UrlLinkFrame, UserUrlLinkFrame} from "./urlLinkFrame";
import {Guards} from "../../utils";

/**
 * Type shortcut for a method that returns a {@link Frame}.
 * @param data Byte vector that contains the frame
 * @param offset Position into the byte vector where the frame begins
 * @param header The header that describes the frame
 * @param version ID3v2 version the frame is encoded with. Must be unsigned 8-bit int
 */
export type FrameCreator = (data: ByteVector, offset: number, header: Id3v2FrameHeader, version: number) => Frame;

/**
 * Performs the necessary operations to determine and create the correct child classes of
 * {@link Frame} for a given raw ID3v2 frame.
 * By default, this will only load frames contained in the library. To add additional frames to the
 * process, register a frame creator with {@link addFrameCreator}.
 */
export class Id3v2FrameFactory {


    private static readonly CUSTOM_FRAME_CREATORS: FrameCreator[] = [];

    /**
     * Adds a custom frame creator to try before using standard frame creation methods.
     * Frame creators are used before standard methods so custom checking can be used and new
     * formats can be added. They are executed in reverse order in which they are added.
     * @param creator Frame creator function
     *     * data: ByteVector Raw ID3v2 frame
     *     * offset: number Offset in data at which the frame data begins (should be int)
     *     * header: Id3v2FrameHeader Header for the frame contained in data
     *     * version: number ID3v2 version the raw frame data is stored in (should be byte)
     *     * returns Frame if method was able to match the frame, falsy otherwise
     */
    public static addFrameCreator(creator: FrameCreator): void {
        Guards.truthy(creator, "creator");
        this.CUSTOM_FRAME_CREATORS.unshift(creator);
    }

    /**
     * Removes all custom frame creators
     */
    public static clearFrameCreators(): void {
        this.CUSTOM_FRAME_CREATORS.length = 0;
    }

    /**
     * Creates a {@link Frame} object by reading it from raw ID3v2 frame data.
     * @param data Raw ID3v2 frame
     * @param file File to read the frame from if `data` is falsy
     * @param offset Index into `file` or in `data` if truthy, at which the
     *     frame begins. After reading, the offset where the next frame can be read is returned in
     *     the `offset` property of the returned object
     * @param version ID3v2 version the frame is encoded with. Must be unsigned 8-bit int
     * @param alreadyUnsynced Whether the entire tag has already been resynchronized
     * @param tagEnd First byte after the tag, relative to the start of the data or file
     * @returns
     *     Undefined is returned if there are no more frames to read.
     *     Object is returned if a frame was found. Object has the following properties:
     *     * frame: {@link Frame} that was read
     *     * offset: updated offset where the next frame starts
     */
    // @TODO: Split into fromFile and fromData
    public static createFrame(
        data: ByteVector,
        file: File,
        offset: number,
        version: number,
        alreadyUnsynced: boolean,
        tagEnd?: number
    ): {frame: Frame, offset: number} {
        Guards.uint(offset, "offset");
        Guards.byte(version, "version");

        let position = 0;
        const frameHeaderSize = Id3v2FrameHeader.getSize(version);

        if (!data && !file) {
            throw new Error("Argument exception: data or file must be provided");
        }

        const end = tagEnd ?? data?.length ?? file.length;
        if (!data) {
            file.seek(offset);
            data = file.readBlock(Math.min(frameHeaderSize, end - offset));
        } else {
            file = undefined;
            position = offset;
        }

        // If the next data's position is 0, assume that we've hit the padding portion of the frame
        if (data.get(position) === 0) {
            return undefined;
        }

        if (data.length - position < frameHeaderSize) {
            throw new CorruptFileError("Incomplete ID3v2 frame header");
        }

        const header = Id3v2FrameHeader.fromData(data.subarray(position, frameHeaderSize), version);
        const frameStartIndex = offset + frameHeaderSize;
        const frameEndIndex = frameStartIndex + header.frameSize;
        if (frameEndIndex > end) {
            throw new CorruptFileError(`Frame ${header.frameId} extends beyond the ID3v2 tag`);
        }

        // Resynchronizing the frame again could remove bytes from its contents.
        if (alreadyUnsynced) {
            header.flags &= ~Id3v2FrameFlags.Unsynchronized;
        }

        // Try to find a custom creator
        for (const creator of this.CUSTOM_FRAME_CREATORS) {
            // @TODO: If we're reading from a file, data will only ever contain the header
            const frame = creator(data, position, header, version);
            if (frame) {
                return {
                    frame: frame,
                    offset: frameEndIndex
                };
            }
        }

        // Lazy object loading handling
        if (file) {
            // Attached picture (frames 4.14)
            // General encapsulated object (frames 4.15)
            // TODO: Make lazy loading optional
            if (header.frameId === FrameIdentifiers.APIC || header.frameId === FrameIdentifiers.GEOB) {
                return {
                    frame: AttachmentFrame.fromFile(
                        file.fileAbstraction,
                        header,
                        frameStartIndex,
                        header.frameSize,
                        version
                    ),
                    offset: frameEndIndex
                };
            }

            // Read remaining part of the frame for the non-lazy Frame
            file.seek(frameStartIndex);
            data = ByteVector.concatenate(data, file.readBlock(header.frameSize));
        }

        try {
            let func: FrameCreator;
            if (header.frameId === FrameIdentifiers.TXXX) {
                // User text identification frame
                func = UserTextInformationFrame.fromOffsetRawData;
            } else if (header.frameId.isTextFrame) {
                // Text identification frame (frames 4.2)
                func = TextInformationFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.UFID) {
                // Unique file identifier (frames 4.1)
                func = UniqueFileIdentifierFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.MCDI) {
                // Music CD identifier (frames 4.5)
                func = MusicCdIdentifierFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.USLT) {
                // Unsynchronized lyrics (frames 4.8)
                func = UnsynchronizedLyricsFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.SYLT) {
                // Synchronized lyrics (frames 4.8)
                func = SynchronizedLyricsFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.COMM) {
                // Comments (frames 4.10)
                func = CommentsFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.RVA2) {
                // Relative volume adjustment (frames 4.11)
                func = RelativeVolumeFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.APIC || header.frameId === FrameIdentifiers.GEOB) {
                // Attached picture (frames 4.14)
                func = AttachmentFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.PCNT) {
                // Play count (frames 4.16)
                func = PlayCountFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.POPM) {
                // Popularimeter (frames 4.17)
                func = PopularimeterFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.USER) {
                // Terms of Use (frames 4.22)
                func = TermsOfUseFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.PRIV) {
                // Private (frames 4.27)
                func = PrivateFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.WXXX) {
                // User URL link
                func = UserUrlLinkFrame.fromOffsetRawData;
            } else if (header.frameId.isUrlFrame) {
                // URL link (frame 4.3.1)
                func = UrlLinkFrame.fromOffsetRawData;
            } else if (header.frameId === FrameIdentifiers.ETCO) {
                // Event timing codes (frames 4.6)
                func = EventTimeCodeFrame.fromOffsetRawData;
            } else {
                // Return unknown
                func = UnknownFrame.fromOffsetRawData;
            }

            return {
                frame: func(data, position, header, version),
                offset: frameEndIndex
            };
        } catch (e: unknown) {
            if (e instanceof CorruptFileError || e instanceof NotImplementedError) {
                throw e;
            }

            throw new CorruptFileError(`Could not decode ID3v2 frame ${header.frameId}: ${e}`);
        }
    }
}
