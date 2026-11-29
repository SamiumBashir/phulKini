import React from 'react';
import ProductDetailPageView from '@/components/shop/ProductDetailPageView';
import { getProductBySlug } from '@/server/products/getProductBySlug';
import { SITE_CONFIG } from '@/lib/config/siteConfig';
import { getProductAvailability } from '@/utils/productUtils';

export async function generateMetadata({ params }) {
  const resolvedParams = await params;
  let product = null;
  try {
    product = await getProductBySlug(resolvedParams.id);
  } catch {
    product = null;
  }

  if (!product) {
    return {
      title: `পণ্যটি খুঁজে পাওয়া যায়নি | ${SITE_CONFIG.name}`,
      description: SITE_CONFIG.description
    };
  }

  const imageUrl = product.images && product.images[0]
    ? (typeof product.images[0] === 'string' ? product.images[0] : product.images[0]?.url)
    : '/og-image.jpg';

  return {
    title: `${product.name} | ${SITE_CONFIG.name}`,
    description: product.shortDescription || product.description,
    openGraph: {
      title: `${product.name} — ${product.categoryName}`,
      description: product.shortDescription || product.description,
      images: [
        {
          url: imageUrl,
          width: 800,
          height: 800,
          alt: product.name
        }
      ]
    }
  };
}

export default async function ProductPage({ params }) {
  const resolvedParams = await params;
  let product = null;
  try {
    product = await getProductBySlug(resolvedParams.id);
  } catch {
    product = null;
  }

  const productUrl = `${SITE_CONFIG.url}/product/${product?.slug || resolvedParams.id}`;
  const imageUrl = product?.images && product.images[0]
    ? (typeof product.images[0] === 'string' ? product.images[0] : product.images[0]?.url)
    : '';

  const structuredData = product ? {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    image: imageUrl ? [imageUrl] : [],
    description: product.shortDescription || product.description,
    sku: `PK-${product.slug || product.id}`,
    brand: {
      '@type': 'Brand',
      name: 'ফুল কিনি (Phul Kini)'
    },
    offers: {
      '@type': 'Offer',
      url: productUrl,
      priceCurrency: 'BDT',
      price: product.price,
      availability: getProductAvailability(product),
      seller: {
        '@type': 'Organization',
        name: 'ফুল কিনি (Phul Kini)'
      }
    }
  } : null;

  return (
    <>
      {structuredData && (
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{ __html: JSON.stringify(structuredData) }}
        />
      )}
      <ProductDetailPageView productId={resolvedParams.id} />
    </>
  );
}
