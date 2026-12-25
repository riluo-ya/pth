import React, { useEffect, useState } from 'react';
import { getThumbnailCandidates } from '../utils/illustration';

interface SongThumbnailProps {
    songId: string;
    /** 手机列表用更大的缩略图 */
    variant?: 'desktop' | 'mobile';
}

/**
 * 曲目列表缩略图：优先加载体积最小的模糊图，失败时依次回退低清/原图。
 * 切歌或加速源变化后候选列表会重算，避免一直停在失效 URL 上。
 */
export const SongThumbnail: React.FC<SongThumbnailProps> = ({ songId, variant = 'desktop' }) => {
    const candidates = getThumbnailCandidates(songId);
    const candidatesKey = candidates.join('|');
    const [index, setIndex] = useState(0);
    const [loaded, setLoaded] = useState(false);

    useEffect(() => {
        setIndex(0);
        setLoaded(false);
    }, [songId, candidatesKey]);

    const failed = index >= candidates.length;
    const boxClass = variant === 'mobile'
        ? 'relative w-16 h-9 flex-none rounded-md overflow-hidden'
        : 'relative w-11 h-[26px] flex-none rounded overflow-hidden';

    return (
        <span className={`${boxClass} bg-[repeating-linear-gradient(135deg,#1e293b_0_4px,#172033_4px_8px)]`}>
            {!failed && (
                <img
                    key={candidates[index]}
                    src={candidates[index]}
                    alt=""
                    loading="lazy"
                    decoding="async"
                    referrerPolicy="no-referrer"
                    onLoad={() => setLoaded(true)}
                    onError={() => {
                        setLoaded(false);
                        setIndex(i => i + 1);
                    }}
                    className={`absolute inset-0 w-full h-full object-cover transition-opacity duration-300 ${loaded ? 'opacity-100' : 'opacity-0'}`}
                />
            )}
        </span>
    );
};
